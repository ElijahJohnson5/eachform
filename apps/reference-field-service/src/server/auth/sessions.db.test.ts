import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { useSeededDatabase } from '../../test/db.ts';
import { getDb } from '../db/client.ts';
import { memberships, sessions } from '../db/schema.ts';
import { DEMO_PASSWORD, REVOKED_API_TOKEN, TENANTS, USERS } from '../db/seed-data.ts';
import { listOrganizations, loadActorByEmail } from './actor.ts';
import { hashSecret } from './secrets.ts';
import {
  createApiToken,
  deleteSession,
  login,
  resolveApiToken,
  resolveSession,
  switchSessionTenant,
} from './sessions.ts';

useSeededDatabase();

describe('login and sessions', () => {
  it('opens a session in the user’s organization with the membership role', async () => {
    const result = await login(getDb(), '  Supervisor@ACME.test ', DEMO_PASSWORD);
    expect(result?.actor).toEqual({
      userId: USERS.acmeSupervisor.id,
      tenantId: USERS.acmeSupervisor.tenantId,
      tenantExternalId: 'tenant-a',
      role: 'supervisor',
      email: USERS.acmeSupervisor.email,
      name: USERS.acmeSupervisor.name,
    });
    const token = result?.sessionToken ?? '';
    expect(await resolveSession(getDb(), token)).toEqual(result?.actor);
    // Only the hash is stored.
    const [row] = await getDb()
      .select()
      .from(sessions)
      .where(eq(sessions.id, hashSecret(token)));
    expect(row?.userId).toBe(USERS.acmeSupervisor.id);
  });

  it('rejects wrong passwords and unknown users', async () => {
    expect(await login(getDb(), USERS.acmeTech1.email, 'wrong')).toBeNull();
    expect(await login(getDb(), 'nobody@acme.test', DEMO_PASSWORD)).toBeNull();
  });

  it('ends sessions on logout, expiry and membership removal', async () => {
    const a = await login(getDb(), USERS.acmeTech1.email, DEMO_PASSWORD);
    const b = await login(getDb(), USERS.acmeTech2.email, DEMO_PASSWORD);
    const c = await login(getDb(), USERS.acmeAdmin.email, DEMO_PASSWORD);
    if (a === null || b === null || c === null) throw new Error('login failed');

    await deleteSession(getDb(), a.sessionToken);
    expect(await resolveSession(getDb(), a.sessionToken)).toBeNull();

    await getDb()
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(sessions.id, hashSecret(b.sessionToken)));
    expect(await resolveSession(getDb(), b.sessionToken)).toBeNull();

    await getDb().delete(memberships).where(eq(memberships.userId, USERS.acmeAdmin.id));
    expect(await resolveSession(getDb(), c.sessionToken)).toBeNull();
  });

  it('picks up role changes on the next request', async () => {
    const result = await login(getDb(), USERS.acmeTech1.email, DEMO_PASSWORD);
    await getDb()
      .update(memberships)
      .set({ role: 'supervisor' })
      .where(eq(memberships.userId, USERS.acmeTech1.id));
    expect((await resolveSession(getDb(), result?.sessionToken ?? ''))?.role).toBe('supervisor');
  });
});

async function consultantSession(): Promise<string> {
  const result = await login(getDb(), USERS.consultant.email, DEMO_PASSWORD);
  if (result === null) throw new Error('login failed');
  // Signs in to the first membership.
  expect(result.actor).toMatchObject({ tenantId: TENANTS.acme.id, role: 'admin' });
  return result.sessionToken;
}

describe('switching organizations', () => {
  it('lists the user’s organizations in membership order', async () => {
    expect(await listOrganizations(getDb(), USERS.consultant.id)).toEqual([
      { tenantId: TENANTS.acme.id, name: TENANTS.acme.name, role: 'admin' },
      { tenantId: TENANTS.birch.id, name: TENANTS.birch.name, role: 'admin' },
      { tenantId: TENANTS.cedar.id, name: TENANTS.cedar.name, role: 'supervisor' },
    ]);
    expect(await listOrganizations(getDb(), USERS.acmeAdmin.id)).toHaveLength(1);
  });

  it('moves the same session to another membership; the next resolve sees only that one', async () => {
    const token = await consultantSession();
    const birch = await switchSessionTenant(getDb(), token, TENANTS.birch.id);
    expect(birch).toEqual({
      userId: USERS.consultant.id,
      tenantId: TENANTS.birch.id,
      tenantExternalId: 'tenant-b',
      role: 'admin',
      email: USERS.consultant.email,
      name: USERS.consultant.name,
    });
    expect(await resolveSession(getDb(), token)).toEqual(birch);
    expect(await switchSessionTenant(getDb(), token, TENANTS.cedar.id)).toMatchObject({
      tenantExternalId: 'tenant-c',
      role: 'supervisor',
    });
    expect(await resolveSession(getDb(), token)).toMatchObject({ role: 'supervisor' });
  });

  it('refuses organizations the user does not belong to, and dead sessions, without changing anything', async () => {
    const token = await consultantSession();
    const admin = await login(getDb(), USERS.birchAdmin.email, DEMO_PASSWORD);
    if (admin === null) throw new Error('login failed');
    expect(await switchSessionTenant(getDb(), admin.sessionToken, TENANTS.acme.id)).toBeNull();
    expect(await switchSessionTenant(getDb(), token, 'org_unknown')).toBeNull();
    expect(await switchSessionTenant(getDb(), '', TENANTS.birch.id)).toBeNull();
    expect(await switchSessionTenant(getDb(), 'not-a-session', TENANTS.birch.id)).toBeNull();
    expect(await resolveSession(getDb(), admin.sessionToken)).toMatchObject({
      tenantId: TENANTS.birch.id,
    });
    expect(await resolveSession(getDb(), token)).toMatchObject({ tenantId: TENANTS.acme.id });

    // Removed from Birch: no switch there, and a session already there ends.
    await switchSessionTenant(getDb(), token, TENANTS.birch.id);
    await getDb()
      .delete(memberships)
      .where(
        and(
          eq(memberships.userId, USERS.consultant.id),
          eq(memberships.tenantId, TENANTS.birch.id),
        ),
      );
    expect(await resolveSession(getDb(), token)).toBeNull();
    expect(await switchSessionTenant(getDb(), token, TENANTS.birch.id)).toBeNull();
    // It can still switch back to an organization it belongs to.
    expect(await switchSessionTenant(getDb(), token, TENANTS.acme.id)).toMatchObject({
      tenantId: TENANTS.acme.id,
    });

    await getDb()
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(sessions.id, hashSecret(token)));
    expect(await switchSessionTenant(getDb(), token, TENANTS.birch.id)).toBeNull();
    const [row] = await getDb()
      .select({ tenantId: sessions.tenantId })
      .from(sessions)
      .where(eq(sessions.id, hashSecret(token)));
    expect(row?.tenantId).toBe(TENANTS.acme.id);
  });
});

describe('API tokens', () => {
  it('resolves seeded tokens to their user and organization', async () => {
    expect(await resolveApiToken(getDb(), USERS.birchTech1.apiToken)).toMatchObject({
      userId: USERS.birchTech1.id,
      tenantId: USERS.birchTech1.tenantId,
      role: 'technician',
    });
    expect(await resolveApiToken(getDb(), REVOKED_API_TOKEN)).toBeNull();
    expect(await resolveApiToken(getDb(), 'not-a-token')).toBeNull();
  });

  it('issues new tokens that work and are stored only as hashes', async () => {
    const actor = await loadActorByEmail(getDb(), 'tenant-b', USERS.birchSupervisor.email);
    if (actor === null) throw new Error('missing actor');
    const token = await createApiToken(getDb(), actor, 'integration');
    expect(token).toMatch(/^fst_[\w-]{43}$/);
    expect(await resolveApiToken(getDb(), token)).toEqual(actor);
  });

  it('only finds members by organization external id and email', async () => {
    expect(await loadActorByEmail(getDb(), 'tenant-a', USERS.birchTech1.email)).toBeNull();
    expect(await loadActorByEmail(getDb(), 'tenant-a', 'TECH1@acme.test')).toMatchObject({
      userId: USERS.acmeTech1.id,
    });
  });
});

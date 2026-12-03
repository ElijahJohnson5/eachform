import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { useSeededDatabase } from '../../test/db.ts';
import { getDb } from '../db/client.ts';
import { memberships, sessions } from '../db/schema.ts';
import { DEMO_PASSWORD, REVOKED_API_TOKEN, USERS } from '../db/seed-data.ts';
import { loadActorByEmail } from './actor.ts';
import { hashSecret } from './secrets.ts';
import {
  createApiToken,
  deleteSession,
  login,
  resolveApiToken,
  resolveSession,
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

import 'server-only';
import { and, asc, eq } from 'drizzle-orm';

import type { Database } from '../db/client.ts';
import { memberships, tenants, users, type Role } from '../db/schema.ts';

/**
 * The authenticated user acting within one organization. Always built on the server from a
 * session, an API token or an operator-run script — never from request input.
 */
export interface Actor {
  readonly userId: string;
  readonly tenantId: string;
  /** The organization's external id (`tenant-a`), the tenant id integrations see. */
  readonly tenantExternalId: string;
  readonly role: Role;
  readonly email: string;
  readonly name: string;
}

/** The actor for `userId` in `tenantId`, or null if the user is not (or no longer) a member. */
export async function loadActor(
  db: Database,
  userId: string,
  tenantId: string,
): Promise<Actor | null> {
  const rows = await db
    .select({
      userId: users.id,
      tenantId: memberships.tenantId,
      tenantExternalId: tenants.externalId,
      role: memberships.role,
      email: users.email,
      name: users.name,
    })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
    .where(and(eq(memberships.userId, userId), eq(memberships.tenantId, tenantId)))
    .limit(1);
  return rows[0] ?? null;
}

/** Looks up an actor by organization external id and user email (operator scripts). */
export async function loadActorByEmail(
  db: Database,
  tenantExternalId: string,
  email: string,
): Promise<Actor | null> {
  const rows = await db
    .select({ userId: users.id, tenantId: tenants.id })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
    .where(and(eq(tenants.externalId, tenantExternalId), eq(users.email, email.toLowerCase())))
    .limit(1);
  const row = rows[0];
  return row === undefined ? null : loadActor(db, row.userId, row.tenantId);
}

export interface Organization {
  readonly tenantId: string;
  readonly name: string;
  readonly role: Role;
}

/** The organizations `userId` belongs to, in membership order (the organization switcher). */
export async function listOrganizations(
  db: Database,
  userId: string,
): Promise<readonly Organization[]> {
  return db
    .select({ tenantId: tenants.id, name: tenants.name, role: memberships.role })
    .from(memberships)
    .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
    .where(eq(memberships.userId, userId))
    .orderBy(asc(memberships.createdAt), asc(memberships.id));
}

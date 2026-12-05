import 'server-only';
import { asc, eq } from 'drizzle-orm';

import type { Actor } from './auth/actor.ts';
import type { Database } from './db/client.ts';
import { memberships, users, type Role } from './db/schema.ts';

/** Most people one `users.list` call returns. */
export const PEOPLE_LIMIT = 100;

export interface Person {
  readonly id: string;
  readonly name: string;
  readonly role: Role;
}

/**
 * The people of the actor's organization (its members), by name: who a feature may name as an
 * assignee. Scoped to the actor's own organization, never to one named by the caller.
 */
export async function listPeopleForActor(db: Database, actor: Actor): Promise<Person[]> {
  return db
    .select({ id: users.id, name: users.name, role: memberships.role })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(eq(memberships.tenantId, actor.tenantId))
    .orderBy(asc(users.name), asc(users.id))
    .limit(PEOPLE_LIMIT);
}

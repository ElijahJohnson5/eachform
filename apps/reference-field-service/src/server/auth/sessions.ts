import 'server-only';
import { and, asc, eq, exists, gt, isNull } from 'drizzle-orm';

import type { Database } from '../db/client.ts';
import { apiTokens, memberships, sessions, users } from '../db/schema.ts';
import { loadActor, type Actor } from './actor.ts';
import { verifyAgainstDummyHash, verifyPassword } from './password.ts';
import { API_TOKEN_PREFIX, generateSecret, hashSecret } from './secrets.ts';

export const SESSION_COOKIE = 'fs_session';
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface LoginResult {
  readonly sessionToken: string;
  readonly actor: Actor;
}

/**
 * Checks email + password and opens a session in the user's first organization. Returns null
 * for unknown users, wrong passwords and users without a membership.
 */
export async function login(
  db: Database,
  email: string,
  password: string,
): Promise<LoginResult | null> {
  const [user] = await db
    .select({ id: users.id, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.email, email.trim().toLowerCase()))
    .limit(1);
  const ok =
    user === undefined
      ? await verifyAgainstDummyHash(password)
      : await verifyPassword(password, user.passwordHash);
  if (!ok || user === undefined) return null;

  const [membership] = await db
    .select({ tenantId: memberships.tenantId })
    .from(memberships)
    .where(eq(memberships.userId, user.id))
    .orderBy(asc(memberships.createdAt), asc(memberships.id))
    .limit(1);
  if (membership === undefined) return null;
  const actor = await loadActor(db, user.id, membership.tenantId);
  if (actor === null) return null;

  const sessionToken = generateSecret();
  await db.insert(sessions).values({
    id: hashSecret(sessionToken),
    userId: user.id,
    tenantId: membership.tenantId,
    expiresAt: new Date(Date.now() + SESSION_TTL_SECONDS * 1000),
  });
  return { sessionToken, actor };
}

/** The actor behind a session cookie value, or null if unknown, expired or no longer a member. */
export async function resolveSession(db: Database, token: string): Promise<Actor | null> {
  if (token === '') return null;
  const [session] = await db
    .select({ userId: sessions.userId, tenantId: sessions.tenantId })
    .from(sessions)
    .where(and(eq(sessions.id, hashSecret(token)), gt(sessions.expiresAt, new Date())))
    .limit(1);
  return session === undefined ? null : loadActor(db, session.userId, session.tenantId);
}

/**
 * Makes `tenantId` the session's active organization, in one statement that also checks the
 * session is live and that its user is (still) a member there. Returns the actor in the new
 * organization, or null and changes nothing if any check fails. The token stays the same: every
 * request re-resolves the actor from the session row, so the switch applies to the very next one.
 */
export async function switchSessionTenant(
  db: Database,
  token: string,
  tenantId: string,
): Promise<Actor | null> {
  if (token === '') return null;
  const [session] = await db
    .update(sessions)
    .set({ tenantId })
    .where(
      and(
        eq(sessions.id, hashSecret(token)),
        gt(sessions.expiresAt, new Date()),
        exists(
          db
            .select({ id: memberships.id })
            .from(memberships)
            .where(
              and(eq(memberships.userId, sessions.userId), eq(memberships.tenantId, tenantId)),
            ),
        ),
      ),
    )
    .returning({ userId: sessions.userId });
  return session === undefined ? null : loadActor(db, session.userId, tenantId);
}

export async function deleteSession(db: Database, token: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.id, hashSecret(token)));
}

/** The actor behind an API bearer token, or null if unknown, revoked or no longer a member. */
export async function resolveApiToken(db: Database, token: string): Promise<Actor | null> {
  if (!token.startsWith(API_TOKEN_PREFIX)) return null;
  const [row] = await db
    .select({ userId: apiTokens.userId, tenantId: apiTokens.tenantId })
    .from(apiTokens)
    .where(and(eq(apiTokens.tokenHash, hashSecret(token)), isNull(apiTokens.revokedAt)))
    .limit(1);
  return row === undefined ? null : loadActor(db, row.userId, row.tenantId);
}

/** Issues an API token for a member. The plain token is returned once and never stored. */
export async function createApiToken(db: Database, actor: Actor, name: string): Promise<string> {
  const token = generateSecret(API_TOKEN_PREFIX);
  await db.insert(apiTokens).values({
    id: `tok_${generateSecret().slice(0, 16)}`,
    tenantId: actor.tenantId,
    userId: actor.userId,
    name,
    tokenHash: hashSecret(token),
  });
  return token;
}

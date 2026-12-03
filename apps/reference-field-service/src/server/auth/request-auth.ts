import 'server-only';
import type { Database } from '../db/client.ts';
import type { Actor } from './actor.ts';
import { isSafeMethod, isSameOriginRequest, readBearerToken, readCookie } from './http.ts';
import { resolveApiToken, resolveSession, SESSION_COOKIE } from './sessions.ts';

export type RequestAuth =
  | { readonly ok: true; readonly actor: Actor; readonly via: 'token' | 'session' }
  | { readonly ok: false; readonly status: 401 | 403; readonly error: string };

/**
 * Authenticates a REST API request. A bearer API token wins; otherwise the session cookie is
 * used, and state-changing requests must then come from our own origin (CSRF).
 */
export async function authenticateRequest(db: Database, request: Request): Promise<RequestAuth> {
  const bearer = readBearerToken(request.headers.get('authorization'));
  if (bearer !== null) {
    const actor = bearer === undefined ? null : await resolveApiToken(db, bearer);
    return actor === null
      ? { ok: false, status: 401, error: 'invalid_token' }
      : { ok: true, actor, via: 'token' };
  }

  const sessionToken = readCookie(request.headers.get('cookie'), SESSION_COOKIE);
  if (sessionToken === undefined) return { ok: false, status: 401, error: 'unauthenticated' };
  if (!isSafeMethod(request.method) && !isSameOriginRequest(request.headers)) {
    return { ok: false, status: 403, error: 'cross_origin_request' };
  }
  const actor = await resolveSession(db, sessionToken);
  return actor === null
    ? { ok: false, status: 401, error: 'unauthenticated' }
    : { ok: true, actor, via: 'session' };
}

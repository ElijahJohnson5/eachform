/**
 * `resolveUser`: the short form of `resolveContext` that `eachform init` generates. The host
 * returns the signed-in user's tenant, id and role (or roles), and optionally its own user object
 * as `host`; the SDK turns that into the trusted context its routes use. Tenant and user always
 * come from the host's verified session, never from anything the browser sends.
 */

import type { ResolvedContext, TrustedContext } from './context.ts';
import { EachformConfigError } from './errors.ts';
import type { EachformServerOptions } from './server-options.ts';

/** The signed-in user, as `resolveUser` returns it. */
export type EachformUser<THost = undefined> = {
  /** Your tenant (organization, workspace, account) id. */
  readonly tenantId: string;
  /** Your user id. */
  readonly id: string;
  /** The user's role in your app (`admin`, `member`, ...). */
  readonly role?: string;
  /** Several roles, instead of `role`. */
  readonly roles?: readonly string[];
  /** The IANA time zone "today" is in for this user (ADR-0037); UTC when absent. */
  readonly timeZone?: string;
} & ([THost] extends [undefined] ? { readonly host?: undefined } : { readonly host: THost });

/** `resolveUser` as the server options declare it. */
export type ResolveUser<THost> = (
  request: Request,
) => Promise<EachformUser<THost> | null | undefined> | EachformUser<THost> | null | undefined;

function rolesOf(user: object): unknown {
  const roles: unknown = Reflect.get(user, 'roles');
  if (roles !== undefined) return Array.isArray(roles) ? [...roles] : roles;
  const role: unknown = Reflect.get(user, 'role');
  return role === undefined ? [] : [role];
}

/**
 * The trusted context of a user `resolveUser` returned. Anything that is not an object passes
 * through unchanged, so the routes' own validation refuses it the same way as a malformed
 * `resolveContext` answer.
 */
export function contextOfUser(user: unknown): unknown {
  if (typeof user !== 'object' || user === null) return user;
  const host: unknown = Reflect.get(user, 'host');
  const timeZone: unknown = Reflect.get(user, 'timeZone');
  return {
    tenantId: Reflect.get(user, 'tenantId'),
    actor: { id: Reflect.get(user, 'id'), roles: rolesOf(user) },
    ...(typeof timeZone === 'string' ? { timeZone } : {}),
    ...(host === undefined ? {} : { host }),
  };
}

/** A user view of a trusted context (for `studio.canPublish` with `resolveContext`). */
export function userOfContext<THost>(
  context: TrustedContext & { readonly host?: unknown },
): EachformUser<THost> {
  const roles = [...context.actor.roles];
  const [role] = roles;
  const user = {
    tenantId: context.tenantId,
    id: context.actor.id,
    roles,
    ...(role === undefined ? {} : { role }),
    ...(context.host === undefined ? {} : { host: context.host }),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `host` is carried as given
  return user as unknown as EachformUser<THost>;
}

/** Only the tenant and actor of a context: what may leave the process. */
export function trustedOnly(context: TrustedContext): TrustedContext {
  return {
    tenantId: context.tenantId,
    actor: { id: context.actor.id, roles: [...context.actor.roles] },
  };
}

/**
 * The options with `resolveUser` turned into `resolveContext`.
 *
 * @throws {EachformConfigError} when both are given, or `resolveUser` is not a function
 */
export function withResolveUser<THost>(
  options: EachformServerOptions<THost>,
): EachformServerOptions<THost> {
  const { resolveUser } = options;
  if (resolveUser === undefined) return options;
  if (typeof resolveUser !== 'function') {
    throw new EachformConfigError('resolveUser must be a function');
  }
  if (options.resolveContext !== undefined) {
    throw new EachformConfigError('pass either resolveUser or resolveContext, not both');
  }
  return {
    ...options,
    resolveContext: async (request: Request) =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated by the routes
      contextOfUser(await resolveUser(request)) as ResolvedContext<THost> | null | undefined,
  };
}

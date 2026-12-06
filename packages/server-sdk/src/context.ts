import { randomBytes } from 'node:crypto';

import type { HostContext } from '@eachform/protocol';

import { isJsonObject } from './json-data.ts';

/**
 * Tenant and actor as the host derived them from its own verified session (cookie, token,
 * server-side session store). Never build it from request bodies, query strings, slot context or
 * any other browser-controlled input.
 */
export interface TrustedContext {
  /** Host tenant identifier (`opaqueId`: printable ASCII subset, 1–128 characters). */
  readonly tenantId: string;
  readonly actor: {
    /** Host user identifier (`opaqueId`). */
    readonly id: string;
    /** Host role names (`^[a-z][a-z0-9_.:-]*$`), unique, at most 32. */
    readonly roles: readonly string[];
  };
  /**
   * The IANA time zone "today" is in for this request (ADR-0037), e.g. `America/New_York`: the
   * tenant's or the user's setting from the host's own data, never the browser. Feature pages
   * that compare dates with today (overdue, days open) use the day there; absent or unknown, UTC.
   * It never leaves the process except as the day it gives (`now` on a panel).
   */
  readonly timeZone?: string;
}

/**
 * What `resolveContext` returns: the {@link TrustedContext} plus, optionally, the host's own
 * session or actor object as `host` (typed by `createEachformServer<THost>`). `host` is handed to
 * resource `authorize` and `resolve` so they can apply the host's own access rules; the SDK never
 * sends it to the runtime, logs it or exports it. Only `tenantId` and `actor` leave the process.
 */
export type ResolvedContext<THost = undefined> = TrustedContext &
  ([THost] extends [undefined] ? { readonly host?: undefined } : { readonly host: THost });

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const ZERO_TRACE_ID = '0'.repeat(32);

/** A fresh W3C trace-id: 32 lowercase hex characters, never all zeros. */
export function newTraceId(): string {
  for (;;) {
    const id = randomBytes(16).toString('hex');
    if (id !== ZERO_TRACE_ID) return id;
  }
}

/** A fresh opaque diagnostic id (32 lowercase hex) that is safe to show to end users. */
export function newDiagnosticId(): string {
  return randomBytes(16).toString('hex');
}

/** `true` for a valid, non-zero W3C trace-id. */
export function isTraceId(value: unknown): value is string {
  return typeof value === 'string' && TRACE_ID_PATTERN.test(value) && value !== ZERO_TRACE_ID;
}

/**
 * Builds the protocol `hostContext` from a trusted context. Only `tenantId`, `actor.id` and
 * `actor.roles` are read; anything else the host put on the object is ignored, and the roles
 * array is copied. The result still has to pass schema validation (patterns, uniqueness,
 * bounds), which also rejects non-string values.
 *
 * @throws {TypeError} if the context is not shaped like a {@link TrustedContext}
 */
export function buildHostContext(
  appId: string,
  environment: string,
  context: TrustedContext,
  traceId: string,
): HostContext {
  if (!isJsonObject(context) || !isJsonObject(context.actor)) {
    throw new TypeError('context must be { tenantId, actor: { id, roles } }');
  }
  if (!Array.isArray(context.actor.roles))
    throw new TypeError('context.actor.roles must be an array');
  return {
    appId,
    environment,
    tenantId: context.tenantId,
    actor: { id: context.actor.id, roles: [...context.actor.roles] },
    traceId,
  };
}

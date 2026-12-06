/**
 * What the same-origin browser routes (slots, submit) share, so both enforce exactly the same
 * protections (docs/phase1/boundary-review.md, findings 1, 2, 9, 10, 11):
 *
 * method → CSRF header → same-origin (`Sec-Fetch-Site`, `Origin` against `allowedOrigins`, never
 * the `Host` header by default) → content type → size limit (declared and streamed) → the
 * route's strict parse → trusted context from `resolveContext` before any name lookup → signed
 * `resolve-slot` with the response MAC verified before parsing, a validated resolution and a
 * matching trace id.
 */

import {
  DOCUMENTS,
  PROTOCOL_VERSION,
  canonicalBytes,
  checkLimits,
  parseDocument,
  validateValue,
} from '@eachform/protocol';
import type { SlotRequest, SlotResolution } from '@eachform/protocol';

import type { ActionDependencies } from './actions.ts';
import { CSRF_HEADER, CSRF_HEADER_VALUE } from './browser-headers.ts';
import { deadlineClock } from './clock.ts';
import { buildHostContext } from './context.ts';
import type { TrustedContext } from './context.ts';
import { isJsonObject } from './json-data.ts';
import { describeError } from './logger.ts';
import type { EachformLogger } from './logger.ts';
import type { RegisteredAction, RegisteredResource, RegisteredSlot } from './registry.ts';
import { awaitWarmUp, callRuntime } from './runtime-client.ts';
import type { ResolvedRuntime } from './runtime-client.ts';
import type { JournalPort } from './sequence-journal.ts';
import type { StorageService } from './storage/feature-store.ts';
import { declaresMoreThan, readLimited } from './streams.ts';
import type { SubmitAuditSink } from './submit-audit.ts';

export { CSRF_HEADER, CSRF_HEADER_VALUE } from './browser-headers.ts';

/** Options for the same-origin routes ({@link EachformServer.handleSlotRequest} and submit). */
export interface SlotRouteOptions {
  /**
   * The app's public origins (`scheme://host[:port]`, exactly as browsers send `Origin`), e.g.
   * `['https://app.example.com']` or `[process.env.APP_ORIGIN]`. A request whose `Origin` is not
   * listed gets 403. Required for browser requests: without it (or {@link trustHostHeader}),
   * every request that carries an `Origin` is refused, because the request's own URL is built
   * from the `Host` header, which a DNS-rebinding page controls.
   */
  readonly allowedOrigins?: readonly string[];
  /**
   * Opt-in to the pre-H4a default: accept an `Origin` equal to the origin of `request.url`.
   * Frameworks build that URL from the `Host` header, so a DNS-rebinding page (`evil.test`
   * resolving to the app) passes. Only for setups whose sessions are cookie-bound to the real
   * origin, e.g. local development. Cannot be combined with {@link allowedOrigins}.
   */
  readonly trustHostHeader?: boolean;
  /** Maximum request body size in bytes, for both routes. Default 16 KiB. */
  readonly maxBodyBytes?: number;
  /** Deadline for the `resolve-slot` runtime call. Default 1000 ms. */
  readonly runtimeTimeoutMs?: number;
  /**
   * Deadline for each resource's `authorize` + `resolve` and each record read, from the moment
   * the call starts (after waiting for a concurrency slot). Default 2000 ms.
   */
  readonly resourceTimeoutMs?: number;
  /**
   * Host resource calls and record reads one request runs at once. Default 8, 1–64. The rest
   * wait in order.
   */
  readonly maxConcurrentResourceCalls?: number;
  /**
   * Host resource calls and record reads one request may make in total. Default 32, 1–128 (the
   * protocol allows 16 panels x 8 data keys). Panels are admitted whole, in resolution order; a
   * panel whose calls do not fit is dropped (`resource_budget_exceeded`).
   */
  readonly maxResourceCallsPerRequest?: number;
}

export interface SlotHandlerDependencies {
  readonly appId: string;
  readonly environment: string;
  readonly runtime: ResolvedRuntime | undefined;
  /** Returns a `ResolvedContext` (checked at runtime), or `null`/`undefined` without a session. */
  readonly resolveContext: ((request: Request) => unknown) | undefined;
  readonly slots: ReadonlyMap<string, RegisteredSlot>;
  readonly resources: ReadonlyMap<string, RegisteredResource>;
  /** Registered actions (a panel referencing an unknown one is dropped). Default none. */
  readonly actions?: ReadonlyMap<string, RegisteredAction>;
  /**
   * The feature store over the server's storage adapter; `undefined` without one (panels that
   * read records are dropped, submits that write one are `unavailable`).
   */
  readonly storage?: Pick<StorageService, 'featureStore'> | undefined;
  /** The action path, for the submit route. */
  readonly actionDependencies?: ActionDependencies;
  /** Journal of page form action sequences (ADR-0018); `undefined` without storage. */
  readonly journal?: JournalPort | undefined;
  /** The host's sink for `submit-audit-event`s (record writes, refused submits). */
  readonly onSubmitAudit?: SubmitAuditSink | undefined;
  readonly logger: Required<EachformLogger>;
  readonly options: SlotRouteOptions;
  /** The construction-time connection warm-up while it runs (see `GuardDependencies`). */
  readonly pendingWarmUp?: () => Promise<unknown> | undefined;
  /** Origins already explained in an `eachform.slot.origin_rejected` log line (per server). */
  readonly rejectedOrigins?: Set<string>;
  /** Receives the generation of each authenticated slot resolution (installation index). */
  readonly observeGeneration?: (generation: number) => void;
}

export const DEFAULT_RUNTIME_TIMEOUT_MS = 1000;
export const DEFAULT_RESOURCE_TIMEOUT_MS = 2000;
export const DEFAULT_MAX_CONCURRENT_RESOURCE_CALLS = 8;
export const DEFAULT_MAX_RESOURCE_CALLS = 32;
/** Upper bounds for the two settings (16 panels x 8 data keys is the protocol's maximum). */
const MAX_CONCURRENT_RESOURCE_CALLS = 64;
const MAX_RESOURCE_CALLS = 128;

export type RouteErrorCode =
  | 'method_not_allowed'
  | 'forbidden'
  | 'unsupported_media_type'
  | 'payload_too_large'
  | 'bad_request'
  | 'unknown_slot'
  | 'not_found'
  | 'unauthenticated'
  | 'invalid_values'
  | 'version_conflict'
  | 'record_limit'
  | 'transition_not_allowed'
  | 'idempotency_conflict'
  | 'sequence_in_progress'
  | 'busy'
  | 'unavailable'
  | 'internal';

export const ROUTE_STATUS: Readonly<Record<RouteErrorCode, number>> = {
  method_not_allowed: 405,
  forbidden: 403,
  unsupported_media_type: 415,
  payload_too_large: 413,
  bad_request: 400,
  unknown_slot: 404,
  not_found: 404,
  unauthenticated: 401,
  invalid_values: 422,
  version_conflict: 409,
  record_limit: 409,
  transition_not_allowed: 409,
  idempotency_conflict: 409,
  sequence_in_progress: 409,
  busy: 503,
  unavailable: 503,
  internal: 500,
};

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

export function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...SECURITY_HEADERS, ...extra } });
}

/** A browser-facing failure. `log` is for server logs only. */
export class RouteError extends Error {
  readonly code: RouteErrorCode;
  readonly log: string;
  readonly level: 'info' | 'warn' | 'error';
  /** The host's reason for a refusal ({@link denied}): the problem's `detail` instead of the code's. */
  said: string | undefined;

  constructor(code: RouteErrorCode, log: string, level: 'info' | 'warn' | 'error' = 'info') {
    super(log);
    this.code = code;
    this.log = log;
    this.level = level;
  }

  /** This error, with the host's reason as the problem's `detail` (when there is one). */
  saying(said: string | undefined): this {
    this.said = said;
    return this;
  }
}

function checkBound(name: string, value: number | undefined, max: number): void {
  if (value !== undefined && !(Number.isInteger(value) && value >= 1 && value <= max)) {
    throw new TypeError(`slotRoute.${name} must be an integer from 1 to ${max}`);
  }
}

/**
 * Validates the routes' origin and fan-out settings at construction.
 *
 * @throws {TypeError} naming the bad setting
 */
export function validateSlotRouteOptions(options: SlotRouteOptions): void {
  const { allowedOrigins, trustHostHeader } = options;
  if (trustHostHeader !== undefined && typeof trustHostHeader !== 'boolean') {
    throw new TypeError('slotRoute.trustHostHeader must be a boolean');
  }
  checkBound(
    'maxConcurrentResourceCalls',
    options.maxConcurrentResourceCalls,
    MAX_CONCURRENT_RESOURCE_CALLS,
  );
  checkBound('maxResourceCallsPerRequest', options.maxResourceCallsPerRequest, MAX_RESOURCE_CALLS);
  if (allowedOrigins === undefined) return;
  if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0) {
    throw new TypeError('slotRoute.allowedOrigins must be a non-empty array of origins');
  }
  if (trustHostHeader) {
    throw new TypeError('slotRoute.allowedOrigins and slotRoute.trustHostHeader are exclusive');
  }
  for (const origin of allowedOrigins) {
    let parsed: URL | undefined;
    try {
      parsed = typeof origin === 'string' ? new URL(origin) : undefined;
    } catch {
      parsed = undefined;
    }
    const valid =
      parsed !== undefined &&
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.origin === origin;
    if (!valid) {
      throw new TypeError(
        `slotRoute.allowedOrigins: ${JSON.stringify(String(origin)).slice(0, 80)} is not an origin like https://app.example.com (scheme, host, optional port; no path or trailing slash)`,
      );
    }
  }
}

/** At most this many distinct rejected origins get the detailed diagnostic, per process. */
const MAX_ORIGIN_DIAGNOSTICS = 32;

/** A browser-supplied origin made safe for a log line (printable ASCII, bounded). */
function loggableOrigin(origin: string): string {
  return /^[\x21-\x7e]{1,128}$/.test(origin) ? origin : '(not printable or too long)';
}

/**
 * Explains a rejected `Origin` to the operator, once per distinct origin (bounded, so a flood of
 * foreign origins cannot flood the log): what was received, what is allowed, how to fix it. The
 * browser still gets a bare 403.
 */
function diagnoseOrigin(
  deps: SlotHandlerDependencies,
  origin: string,
  expected: readonly string[],
) {
  const received = loggableOrigin(origin);
  const seen = deps.rejectedOrigins;
  if (seen === undefined || seen.has(received) || seen.size >= MAX_ORIGIN_DIAGNOSTICS) return;
  seen.add(received);
  const configured = deps.options.allowedOrigins !== undefined;
  deps.logger.warn('eachform.slot.origin_rejected', {
    receivedOrigin: received,
    expectedOrigins: configured ? expected.join(' ') : '(slotRoute.allowedOrigins not set)',
    hint: configured
      ? 'The slot route only accepts these exact origins. If this is your app (e.g. opened at 127.0.0.1 instead of localhost, another port or scheme), add it to slotRoute.allowedOrigins, e.g. via APP_ORIGIN, or open the app at an allowed origin. Panels do not render until then.'
      : 'Set slotRoute.allowedOrigins to the app public origin(s) exactly as browsers send Origin, e.g. [process.env.APP_ORIGIN]. Panels do not render until then.',
  });
}

function checkSameOrigin(request: Request, deps: SlotHandlerDependencies): void {
  const { options } = deps;
  if (request.headers.get(CSRF_HEADER) !== CSRF_HEADER_VALUE) {
    throw new RouteError('forbidden', `missing ${CSRF_HEADER} header`);
  }
  const site = request.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin') {
    throw new RouteError('forbidden', `sec-fetch-site is ${site.slice(0, 32)}`);
  }
  const origin = request.headers.get('origin');
  if (origin === null) return;
  let expected: readonly string[];
  if (options.allowedOrigins !== undefined) {
    expected = options.allowedOrigins;
  } else if (options.trustHostHeader === true) {
    try {
      expected = [new URL(request.url).origin];
    } catch {
      expected = [];
    }
  } else {
    // Never derive the expected origin from the request (Host header) by default.
    diagnoseOrigin(deps, origin, []);
    throw new RouteError(
      'forbidden',
      'slotRoute.allowedOrigins is not configured; refusing a browser request',
      'error',
    );
  }
  if (!expected.includes(origin)) {
    diagnoseOrigin(deps, origin, expected);
    throw new RouteError('forbidden', 'origin not allowed');
  }
}

function isJsonContentType(value: string | null): boolean {
  if (value === null) return false;
  const [type, ...parameters] = value.split(';').map((part) => part.trim().toLowerCase());
  if (type !== 'application/json') return false;
  return parameters.every(
    (parameter) => !parameter.startsWith('charset=') || parameter === 'charset=utf-8',
  );
}

async function readBody(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = request.headers.get('content-length');
  if (declaresMoreThan(declared, maxBytes)) {
    throw new RouteError('payload_too_large', `content-length over ${maxBytes}`);
  }
  const body = await readLimited(request.body, maxBytes);
  if (!body) throw new RouteError('payload_too_large', `body over ${maxBytes} bytes`);
  return body;
}

/**
 * Method, CSRF header, same origin, content type and size, in that order; returns the raw body.
 * Nothing is parsed and no host code runs before all of them pass.
 */
export async function readBrowserPost(
  deps: SlotHandlerDependencies,
  request: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  if (request.method !== 'POST') throw new RouteError('method_not_allowed', request.method);
  checkSameOrigin(request, deps);
  if (!isJsonContentType(request.headers.get('content-type'))) {
    throw new RouteError('unsupported_media_type', 'content-type is not application/json');
  }
  return readBody(request, maxBytes);
}

/**
 * Separates what `resolveContext` returned into the trusted context (a fresh copy of `tenantId`
 * and `actor`, the only parts that leave the process) and the host's own `host` object (handed to
 * resolvers and actions only).
 */
export function splitResolvedContext(resolved: unknown): {
  trusted: TrustedContext;
  host: unknown;
} {
  if (!isJsonObject(resolved) || !isJsonObject(resolved['actor'])) {
    throw new RouteError(
      'internal',
      'resolveContext must return { tenantId, actor: { id, roles }, host? } or null',
      'error',
    );
  }
  const { actor } = resolved;
  const roles = actor['roles'];
  const tenantId = resolved['tenantId'];
  const id = actor['id'];
  if (
    typeof tenantId !== 'string' ||
    typeof id !== 'string' ||
    !Array.isArray(roles) ||
    !roles.every((role): role is string => typeof role === 'string')
  ) {
    throw new RouteError('internal', 'resolveContext returned a malformed context', 'error');
  }
  // Patterns, lengths and uniqueness are checked when the slot-request is validated.
  // The request's time zone (ADR-0037) stays in the process; only the day it gives is sent.
  const timeZone = resolved['timeZone'];
  const trusted: TrustedContext = Object.freeze({
    tenantId,
    actor: Object.freeze({ id, roles: Object.freeze([...roles]) }),
    ...(typeof timeZone === 'string' ? { timeZone } : {}),
  });
  return { trusted, host: resolved['host'] };
}

/**
 * Tenant and actor from the host's session. Runs before any slot lookup, so an anonymous caller
 * gets the same 401 for registered and unknown names. The body never contributes identity.
 */
export async function authenticate(
  deps: SlotHandlerDependencies,
  request: Request,
): Promise<{ trusted: TrustedContext; host: unknown }> {
  if (!deps.resolveContext) {
    throw new RouteError('internal', 'resolveContext is not configured', 'error');
  }
  let resolved: unknown;
  try {
    resolved = await deps.resolveContext(request);
  } catch (error) {
    throw new RouteError('internal', `resolveContext threw ${describeError(error)}`, 'error');
  }
  if (resolved === null || resolved === undefined) {
    throw new RouteError('unauthenticated', 'resolveContext returned no context');
  }
  return splitResolvedContext(resolved);
}

/** The registered slot for a browser-named slot, with its context hint validated. */
export function lookUpSlot(
  deps: SlotHandlerDependencies,
  name: string,
  slotContext: unknown,
): RegisteredSlot {
  const slot = deps.slots.get(name);
  if (!slot) throw new RouteError('unknown_slot', `slot ${name} is not registered`);
  const problems = slot.context.check(slotContext);
  if (problems) throw new RouteError('bad_request', `slotContext ${problems.join('; ')}`);
  return slot;
}

/**
 * The authoritative panels for a slot: a signed `resolve-slot` call with the trusted context,
 * the response MAC checked before anything is parsed, the resolution validated as a protocol
 * `slot-resolution` (all four stages, including the Phase 2 members' checks against each tree)
 * and its trace id matched. Any failure is `unavailable`: no panel and no host call without an
 * authenticated resolution.
 */
export async function resolveSlot(
  deps: SlotHandlerDependencies,
  // Only its abort signal is read: a browser `Request`, or a server-side caller's own signal.
  request: { readonly signal: AbortSignal },
  slot: RegisteredSlot,
  trusted: TrustedContext,
  slotContext: Readonly<Record<string, unknown>>,
  traceId: string,
): Promise<SlotResolution> {
  if (!deps.runtime) throw new RouteError('unavailable', 'no runtime is configured', 'error');

  let requestBytes: Uint8Array;
  try {
    const slotRequest: SlotRequest = {
      protocol: PROTOCOL_VERSION,
      slot: slot.name,
      slotVersion: slot.version,
      context: buildHostContext(deps.appId, deps.environment, trusted, traceId),
      slotContext,
    };
    validateValue('slot-request', slotRequest);
    requestBytes = canonicalBytes(slotRequest);
    checkLimits(requestBytes, DOCUMENTS['slot-request']);
  } catch (error) {
    throw new RouteError('internal', `slot-request invalid: ${describeError(error)}`, 'error');
  }

  // One-time client setup is not part of the runtime call's deadline (F1).
  await awaitWarmUp(deps.pendingWarmUp?.(), request.signal);
  const result = await callRuntime(deps.runtime, {
    method: 'POST',
    path: '/v1/resolve-slot',
    body: requestBytes,
    signed: true,
    deadline: deadlineClock().now() + (deps.options.runtimeTimeoutMs ?? DEFAULT_RUNTIME_TIMEOUT_MS),
    maxResponseBytes: DOCUMENTS['slot-resolution'].maxBytes,
    signal: request.signal,
  });
  if (!result.ok) {
    const level = result.kind === 'unauthenticated_response' ? 'error' : 'warn';
    throw new RouteError('unavailable', `resolve-slot ${result.kind}: ${result.detail}`, level);
  }
  let resolution: SlotResolution;
  try {
    resolution = parseDocument('slot-resolution', result.body);
  } catch (error) {
    throw new RouteError('unavailable', `slot-resolution ${describeError(error)}`, 'warn');
  }
  if (resolution.traceId !== traceId) {
    throw new RouteError(
      'unavailable',
      'slot-resolution traceId does not match the request',
      'warn',
    );
  }
  deps.observeGeneration?.(resolution.generation);
  return resolution;
}

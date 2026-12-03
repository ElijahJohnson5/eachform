/**
 * Same-origin browser route for slots (draft §4): `(Request) => Promise<Response>` on the Web
 * Fetch API, so any framework that speaks `Request`/`Response` can mount it.
 *
 * Request flow: method → CSRF header → same-origin (Sec-Fetch-Site, Origin) → content type →
 * size → strict JSON parse → trusted context from `resolveContext` (never the body) → known slot
 * → slot context schema → signed `resolve-slot` call → response MAC and validation → per panel:
 * only resources the slot allows (host-side allowlist) and that are registered, `authorize` then
 * `resolve` in-process (bounded: concurrent calls and calls per request), output schema check. A panel
 * with any failing resource is dropped and its diagnosticId logged; the page never breaks.
 *
 * The browser only ever sees `{ panels }` or `{ error, diagnosticId? }`. Runtime URLs,
 * credentials, raw errors and validation messages stay in server logs.
 */

import {
  DOCUMENTS,
  PROTOCOL_VERSION,
  ProtocolError,
  canonicalBytes,
  checkLimits,
  parseDocument,
  validateValue,
} from '@adaptive/protocol';
import type {
  DataRequest,
  ResolvedPanel,
  SlotPanel,
  SlotRequest,
  SlotResponse,
} from '@adaptive/protocol';

import { Authorized } from './authorized.ts';
import {
  BROWSER_SLOT_REQUEST_LIMITS,
  parseBrowserSlotRequest,
  validateBrowserSlotRequest,
} from './browser-slot-request.ts';
import { buildHostContext, newDiagnosticId, newTraceId } from './context.ts';
import type { TrustedContext } from './context.ts';
import { NotJsonError, isJsonObject, toJsonData } from './json-data.ts';
import type { JsonObject, JsonValue } from './json-data.ts';
import { describeError } from './logger.ts';
import type { AdaptiveLogger, LogFields } from './logger.ts';
import type { RegisteredResource, RegisteredSlot } from './registry.ts';
import { awaitWarmUp, callRuntime } from './runtime-client.ts';
import type { ResolvedRuntime } from './runtime-client.ts';
import { declaresMoreThan, readLimited } from './streams.ts';

/** Header the browser client must send. A cross-origin page cannot set it without a CORS preflight. */
export const CSRF_HEADER = 'x-adaptive-request';
export const CSRF_HEADER_VALUE = '1';

/** Options for {@link AdaptiveServer.handleSlotRequest}. */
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
  /** Maximum request body size in bytes. Default 16 KiB. */
  readonly maxBodyBytes?: number;
  /** Deadline for the `resolve-slot` runtime call. Default 1000 ms. */
  readonly runtimeTimeoutMs?: number;
  /**
   * Deadline for each resource's `authorize` + `resolve`, from the moment the call starts (after
   * waiting for a concurrency slot). Default 2000 ms.
   */
  readonly resourceTimeoutMs?: number;
  /**
   * Host resource calls (`authorize` + `resolve`) one slot request runs at once. Default 8,
   * 1–64. The rest wait in order.
   */
  readonly maxConcurrentResourceCalls?: number;
  /**
   * Host resource calls one slot request may make in total. Default 32, 1–128 (the protocol
   * allows 16 panels x 8 data keys). Panels are admitted whole, in resolution order; a panel
   * whose calls do not fit is dropped (`resource_budget_exceeded`).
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
  readonly logger: Required<AdaptiveLogger>;
  readonly options: SlotRouteOptions;
  /** The construction-time connection warm-up while it runs (see `GuardDependencies`). */
  readonly pendingWarmUp?: () => Promise<unknown> | undefined;
  /** Origins already explained in an `adaptive.slot.origin_rejected` log line (per server). */
  readonly rejectedOrigins?: Set<string>;
}

const DEFAULT_RUNTIME_TIMEOUT_MS = 1000;
const DEFAULT_RESOURCE_TIMEOUT_MS = 2000;
const DEFAULT_MAX_CONCURRENT_RESOURCE_CALLS = 8;
const DEFAULT_MAX_RESOURCE_CALLS = 32;
/** Upper bounds for the two settings (16 panels x 8 data keys is the protocol's maximum). */
const MAX_CONCURRENT_RESOURCE_CALLS = 64;
const MAX_RESOURCE_CALLS = 128;

type ErrorCode =
  | 'method_not_allowed'
  | 'forbidden'
  | 'unsupported_media_type'
  | 'payload_too_large'
  | 'bad_request'
  | 'unknown_slot'
  | 'unauthenticated'
  | 'unavailable'
  | 'internal';

const STATUS: Readonly<Record<ErrorCode, number>> = {
  method_not_allowed: 405,
  forbidden: 403,
  unsupported_media_type: 415,
  payload_too_large: 413,
  bad_request: 400,
  unknown_slot: 404,
  unauthenticated: 401,
  unavailable: 503,
  internal: 500,
};

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...SECURITY_HEADERS, ...extra } });
}

/** A browser-facing failure. `log` is for server logs only. */
class RouteError extends Error {
  readonly code: ErrorCode;
  readonly log: string;
  readonly level: 'info' | 'warn' | 'error';

  constructor(code: ErrorCode, log: string, level: 'info' | 'warn' | 'error' = 'info') {
    super(log);
    this.code = code;
    this.log = log;
    this.level = level;
  }
}

function checkBound(name: string, value: number | undefined, max: number): void {
  if (value !== undefined && !(Number.isInteger(value) && value >= 1 && value <= max)) {
    throw new TypeError(`slotRoute.${name} must be an integer from 1 to ${max}`);
  }
}

/**
 * Validates the slot route's origin and fan-out settings at construction.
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
  deps.logger.warn('adaptive.slot.origin_rejected', {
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
 * Separates what `resolveContext` returned into the trusted context (a fresh copy of `tenantId`
 * and `actor`, the only parts that leave the process) and the host's own `host` object (handed to
 * resolvers only).
 */
function splitResolvedContext(resolved: unknown): { trusted: TrustedContext; host: unknown } {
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
  const trusted: TrustedContext = Object.freeze({
    tenantId,
    actor: Object.freeze({ id, roles: Object.freeze([...roles]) }),
  });
  return { trusted, host: resolved['host'] };
}

/** Runs `work` with an AbortSignal that fires after `timeoutMs`; rejects on timeout. */
async function withTimeout<T>(
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new PanelDrop('resource_timeout'));
    }, timeoutMs);
  });
  const running = work(controller.signal);
  // A late rejection after the timeout won must not become an unhandled rejection.
  running.catch(() => undefined);
  try {
    return await Promise.race([running, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

type DropReason =
  | 'unknown_resource'
  | 'resource_not_allowed_in_slot'
  | 'invalid_resource_input'
  | 'unauthorized'
  | 'not_found'
  | 'authorize_failed'
  | 'resolve_failed'
  | 'resource_timeout'
  | 'invalid_resource_output'
  | 'resource_budget_exceeded';

class PanelDrop extends Error {
  readonly reason: DropReason;
  readonly resource: string | undefined;
  readonly detail: string | undefined;

  constructor(reason: DropReason, resource?: string, detail?: string) {
    super(reason);
    this.reason = reason;
    this.resource = resource;
    this.detail = detail;
  }
}

interface PanelScope {
  readonly deps: SlotHandlerDependencies;
  readonly slot: string;
  /** The slot's host-side resource allowlist (`slot(name, { resources })`). */
  readonly allowedResources: ReadonlySet<string>;
  readonly context: TrustedContext;
  /** The host's own object from `resolveContext`; only ever passed to resolvers. */
  readonly host: unknown;
  readonly traceId: string;
  readonly resourceTimeoutMs: number;
}

async function callResource(
  scope: PanelScope,
  feature: string,
  name: string,
  input: Readonly<Record<string, unknown>>,
): Promise<JsonObject> {
  const resource = scope.deps.resources.get(name);
  if (!resource) throw new PanelDrop('unknown_resource', name);
  const problems = resource.input.check(input);
  if (problems) throw new PanelDrop('invalid_resource_input', name, problems.join('; '));

  const value = await withTimeout(scope.resourceTimeoutMs, async (signal) => {
    const args = {
      tenantId: scope.context.tenantId,
      actor: scope.context.actor,
      context: scope.context,
      host: scope.host,
      input,
      feature,
      slot: scope.slot,
      traceId: scope.traceId,
      signal,
    };
    let allowed: unknown;
    try {
      allowed = await resource.authorize(args);
    } catch (error) {
      throw new PanelDrop(
        'authorize_failed',
        name,
        error instanceof Error ? error.name : typeof error,
      );
    }
    // Exactly `true`, or a grant made by `authorized(value)`; nothing else allows.
    if (allowed !== true && !Authorized.is(allowed)) throw new PanelDrop('unauthorized', name);
    const granted = allowed === true ? undefined : allowed.value;
    let resolved: unknown;
    try {
      resolved = await resource.resolve({ ...args, authorized: granted });
    } catch (error) {
      throw new PanelDrop(
        'resolve_failed',
        name,
        error instanceof Error ? error.name : typeof error,
      );
    }
    return resolved;
  });

  // `resolve` found nothing (e.g. the record disappeared after `authorize`): no panel.
  if (value === null || value === undefined) throw new PanelDrop('not_found', name);
  let output: JsonValue;
  try {
    output = toJsonData(value);
  } catch (error) {
    const detail = error instanceof NotJsonError ? error.message : 'not JSON';
    throw new PanelDrop('invalid_resource_output', name, detail);
  }
  // slot-response carries one JSON object per data key.
  if (!isJsonObject(output)) throw new PanelDrop('invalid_resource_output', name, 'not an object');
  const outputProblems = resource.output.check(output);
  if (outputProblems) {
    throw new PanelDrop('invalid_resource_output', name, outputProblems.join('; '));
  }
  return output;
}

/** Runs at most `max` tasks at once; the rest wait in order. A finished task hands its slot on. */
class Limiter {
  readonly #max: number;
  #active = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(max: number) {
    this.#max = max;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#active < this.#max) {
      this.#active += 1;
    } else {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    }
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#active -= 1;
    }
  }
}

/** Host resource calls one slot request may still make. */
interface CallBudget {
  remaining: number;
}

/** A panel whose calls passed every check and fit the budget, ready to run. */
interface PanelPlan {
  readonly panel: ResolvedPanel;
  readonly fields: LogFields;
  readonly diagnosticId: string;
  readonly entries: readonly (readonly [string, DataRequest])[];
}

function logDrop(scope: PanelScope, fields: LogFields, error: unknown): undefined {
  if (error instanceof PanelDrop) {
    scope.deps.logger.warn('adaptive.slot.panel_dropped', {
      ...fields,
      reason: error.reason,
      resource: error.resource,
      detail: error.detail,
    });
  } else {
    scope.deps.logger.error('adaptive.slot.panel_dropped', {
      ...fields,
      reason: 'internal_error',
      detail: describeError(error),
    });
  }
  return undefined;
}

/**
 * Checks every call of a panel before any runs, so a resource the slot does not allow never
 * triggers host code, and reserves the panel's calls from the request budget (panels in
 * resolution order; a panel that does not fit is dropped whole). Synchronous, so the budget is
 * spent in a deterministic order. (The slot-resolution semantic check already guarantees that
 * the data keys equal the tree's and name the same resources.)
 */
function planPanel(
  scope: PanelScope,
  panel: ResolvedPanel,
  budget: CallBudget,
): PanelPlan | undefined {
  const diagnosticId = newDiagnosticId();
  const fields = {
    traceId: scope.traceId,
    diagnosticId,
    slot: scope.slot,
    feature: panel.feature,
    panelId: panel.panelId,
  };
  try {
    const entries: (readonly [string, DataRequest])[] = [];
    for (const [key, call] of Object.entries(panel.data)) {
      // Parsed JSON never holds `undefined`; the generated index signature only allows it.
      if (call === undefined) throw new Error(`data.${key} is undefined`);
      // The host decides what a slot may expose, whatever the runtime asks for.
      if (!scope.allowedResources.has(call.resource)) {
        throw new PanelDrop('resource_not_allowed_in_slot', call.resource);
      }
      if (!scope.deps.resources.has(call.resource)) {
        throw new PanelDrop('unknown_resource', call.resource);
      }
      entries.push([key, call]);
    }
    if (entries.length > budget.remaining) {
      throw new PanelDrop(
        'resource_budget_exceeded',
        undefined,
        `${entries.length} calls, ${budget.remaining} left in this request`,
      );
    }
    budget.remaining -= entries.length;
    return { panel, fields, diagnosticId, entries };
  } catch (error) {
    return logDrop(scope, fields, error);
  }
}

/**
 * Runs a planned panel's calls through the request's limiter. Any failing call drops the whole
 * panel (the browser never receives partial data), and its calls that have not started yet are
 * skipped.
 */
async function runPanel(
  scope: PanelScope,
  limiter: Limiter,
  plan: PanelPlan,
): Promise<SlotPanel | undefined> {
  const { panel, fields, diagnosticId } = plan;
  let dropped = false;
  try {
    const values = await Promise.all(
      plan.entries.map(async ([key, call]) => {
        const value = await limiter.run(async () => {
          // Promise.all already rejected with the first failure; this is never logged.
          if (dropped) throw new PanelDrop('resolve_failed', call.resource, 'panel dropped');
          try {
            return await callResource(scope, panel.feature, call.resource, call.input);
          } catch (error) {
            // Set before the limiter hands this slot to the next queued call.
            dropped = true;
            throw error;
          }
        });
        return [key, value] as const;
      }),
    );
    scope.deps.logger.info('adaptive.slot.panel_served', fields);
    return {
      feature: panel.feature,
      panelId: panel.panelId,
      diagnosticId,
      tree: panel.tree,
      data: Object.fromEntries(values),
    };
  } catch (error) {
    return logDrop(scope, fields, error);
  }
}

async function handle(
  deps: SlotHandlerDependencies,
  request: Request,
  traceId: string,
): Promise<Response> {
  if (request.method !== 'POST') {
    return json(405, { error: 'method_not_allowed' }, { allow: 'POST' });
  }
  checkSameOrigin(request, deps);
  if (!isJsonContentType(request.headers.get('content-type'))) {
    throw new RouteError('unsupported_media_type', 'content-type is not application/json');
  }
  const maxBodyBytes = deps.options.maxBodyBytes ?? BROWSER_SLOT_REQUEST_LIMITS.maxBytes;
  const bytes = await readBody(request, maxBodyBytes);

  let body;
  try {
    body = parseBrowserSlotRequest(bytes, maxBodyBytes);
  } catch (error) {
    if (error instanceof ProtocolError) throw new RouteError('bad_request', `body ${error.stage}`);
    throw error;
  }

  // Authenticate before the slot lookup, so an anonymous caller gets the same 401 for registered
  // and unknown slots and cannot enumerate the integration surface.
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
  const { trusted, host } = splitResolvedContext(resolved);

  const slot = deps.slots.get(body.slot);
  if (!slot) throw new RouteError('unknown_slot', `slot ${body.slot} is not registered`);

  const problems = slot.context.check(body.slotContext);
  if (problems) throw new RouteError('bad_request', `slotContext ${problems.join('; ')}`);

  if (!deps.runtime) throw new RouteError('unavailable', 'no runtime is configured', 'error');

  let slotRequest: SlotRequest;
  let requestBytes: Uint8Array;
  try {
    slotRequest = {
      protocol: PROTOCOL_VERSION,
      slot: slot.name,
      slotVersion: slot.version,
      context: buildHostContext(deps.appId, deps.environment, trusted, traceId),
      slotContext: body.slotContext,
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
    deadline: Date.now() + (deps.options.runtimeTimeoutMs ?? DEFAULT_RUNTIME_TIMEOUT_MS),
    maxResponseBytes: DOCUMENTS['slot-resolution'].maxBytes,
    signal: request.signal,
  });
  if (!result.ok) {
    // No panel and no host resource call without an authenticated resolution.
    const level = result.kind === 'unauthenticated_response' ? 'error' : 'warn';
    throw new RouteError('unavailable', `resolve-slot ${result.kind}: ${result.detail}`, level);
  }
  let resolution;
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

  const scope: PanelScope = {
    deps,
    slot: slot.name,
    allowedResources: slot.resources,
    context: trusted,
    host,
    traceId,
    resourceTimeoutMs: deps.options.resourceTimeoutMs ?? DEFAULT_RESOURCE_TIMEOUT_MS,
  };
  // Bounded fan-out: at most `maxResourceCallsPerRequest` host resource calls per browser
  // request (whole panels, in resolution order), at most `maxConcurrentResourceCalls` at once.
  const budget: CallBudget = {
    remaining: deps.options.maxResourceCallsPerRequest ?? DEFAULT_MAX_RESOURCE_CALLS,
  };
  const plans = resolution.panels.map((panel) => planPanel(scope, panel, budget));
  const limiter = new Limiter(
    deps.options.maxConcurrentResourceCalls ?? DEFAULT_MAX_CONCURRENT_RESOURCE_CALLS,
  );
  const panels = await Promise.all(
    plans.map(async (plan) => (plan ? runPanel(scope, limiter, plan) : undefined)),
  );
  const response: SlotResponse = {
    panels: panels.filter((panel): panel is SlotPanel => panel !== undefined),
  };
  deps.logger.debug('adaptive.slot.resolved', {
    traceId,
    slot: slot.name,
    generation: resolution.generation,
    panels: response.panels.length,
    dropped: resolution.panels.length - response.panels.length,
  });
  try {
    validateValue('slot-response', response);
  } catch (error) {
    throw new RouteError('internal', `slot-response invalid: ${describeError(error)}`, 'error');
  }
  return json(200, response);
}

/** Compiles the route's validators ahead of the first request (Ajv compiles lazily). */
export function warmUpSlotValidators(): void {
  const warmUps = [
    () => validateBrowserSlotRequest({}),
    () => validateValue('slot-request', {}),
    () => validateValue('slot-resolution', {}),
    () => validateValue('slot-response', {}),
  ];
  for (const warmUp of warmUps) {
    try {
      warmUp();
    } catch {
      // `{}` is invalid on purpose; only the compile matters.
    }
  }
}

/** The route handler. Never throws; every failure is a JSON error response. */
export async function handleSlotRequest(
  deps: SlotHandlerDependencies,
  request: Request,
): Promise<Response> {
  const traceId = newTraceId();
  try {
    return await handle(deps, request, traceId);
  } catch (error) {
    const routeError =
      error instanceof RouteError
        ? error
        : new RouteError('internal', describeError(error), 'error');
    const exposeDiagnostic = routeError.code === 'unavailable' || routeError.code === 'internal';
    const diagnosticId = exposeDiagnostic ? newDiagnosticId() : undefined;
    deps.logger[routeError.level]('adaptive.slot.request_failed', {
      traceId,
      diagnosticId,
      code: routeError.code,
      detail: routeError.log,
    });
    return json(
      STATUS[routeError.code],
      diagnosticId ? { error: routeError.code, diagnosticId } : { error: routeError.code },
    );
  }
}

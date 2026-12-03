/**
 * Host actions (spec §4.2, §4.5; draft §5): typed, host-authorized, idempotent, audited
 * operations a user triggers from a feature panel (form `thenAction`, `button`) or host code.
 *
 * One call: input → JSON copy + input schema → host `authorize` (exactly `true` or
 * `authorized(value)`) → idempotency claim per (app, env, tenant, action, key) → `run` with a
 * deadline → output schema → stored result (24 h) → audit event. The call is split in two
 * ({@link prepareAction}: everything up to `authorize`; {@link executeAction}: the rest) so the
 * submit route can refuse an unauthorized action before it writes a record.
 *
 * Every call, also a refused or failed one, emits one audit event through the host's `onAudit`
 * with the actor, action, scope, a SHA-256 digest of the canonical input (never the input),
 * outcome and trace id. Without `onAudit` or `storage`, actions fail closed (`action_unavailable`).
 */

import { digestJson } from '@adaptive/protocol';

import { withTimeout } from './async.ts';
import { Authorized } from './authorized.ts';
import { newDiagnosticId } from './context.ts';
import type { TrustedContext } from './context.ts';
import { ActionError } from './errors.ts';
import type { ActionErrorCode } from './errors.ts';
import type { IdempotencyPort, IdempotencyScope } from './feature-store.ts';
import { NotJsonError, toJsonData } from './json-data.ts';
import type { JsonValue } from './json-data.ts';
import { describeError } from './logger.ts';
import type { AdaptiveLogger } from './logger.ts';
import type { RegisteredAction } from './registry.ts';

/** How long a completed call's result is kept and replayed for its key. */
export const IDEMPOTENCY_TTL_MS: number = 24 * 60 * 60 * 1000;
/** A running call holds its key this long beyond its deadline (a crashed process frees it). */
const LEASE_MARGIN_MS = 60_000;
export const DEFAULT_ACTION_TIMEOUT_MS: number = 10_000;
export const MAX_ACTION_TIMEOUT_MS: number = 60_000;
/** Keys accepted from host code. The browser's submit body is stricter (32 lowercase hex). */
const KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * - `succeeded`: `run` ran and its result was stored
 * - `replayed`: the key's stored result was returned; `run` did not run again
 * - `denied`: `authorize` did not allow the call
 * - `invalid_input`: input or key rejected before `authorize`
 * - `conflict`: the key is in use (running, or used with other input or by another actor)
 * - `failed`: `authorize` or `run` threw, or the output failed its schema
 * - `timed_out`: `run` missed its deadline; its effect is unknown
 * - `unavailable`: storage failed or is not configured
 */
export type ActionOutcome =
  | 'succeeded'
  | 'replayed'
  | 'denied'
  | 'invalid_input'
  | 'conflict'
  | 'failed'
  | 'timed_out'
  | 'unavailable';

/** One audit event per action call, for the host's own audit log. Never contains raw input. */
export interface ActionAuditEvent {
  readonly type: 'adaptive.action';
  readonly action: string;
  /** `null` for an unknown action. */
  readonly actionVersion: string | null;
  readonly outcome: ActionOutcome;
  /** The {@link ActionError} code for refused and failed calls. */
  readonly code?: ActionErrorCode;
  readonly actor: { readonly id: string; readonly roles: readonly string[] };
  readonly scope: {
    readonly appId: string;
    readonly environment: string;
    readonly tenantId: string;
    /** The feature, slot and panel that triggered the call; `null` from host code. */
    readonly feature: string | null;
    readonly slot: string | null;
    readonly panelId: string | null;
  };
  /** `sha256:` digest of the canonical (RFC 8785) input; `null` if the input was not JSON. */
  readonly inputDigest: string | null;
  readonly idempotencyKey: string;
  readonly traceId: string;
  /** ISO 8601 time the call finished. */
  readonly at: string;
  readonly durationMs: number;
  /** For `failed`, `timed_out` and `unavailable`: the id in the server logs. */
  readonly diagnosticId?: string;
}

export type AuditSink = (event: ActionAuditEvent) => void | Promise<void>;

export interface ActionDependencies {
  readonly appId: string;
  readonly environment: string;
  readonly actions: ReadonlyMap<string, RegisteredAction>;
  readonly logger: Required<AdaptiveLogger>;
  readonly onAudit: AuditSink | undefined;
  /** `undefined` without a storage adapter: every action call is `action_unavailable`. */
  readonly idempotency: IdempotencyPort | undefined;
  readonly now?: () => number;
}

/** Who calls, from where, with which key. */
export interface ActionCall {
  readonly context: TrustedContext;
  readonly host: unknown;
  readonly idempotencyKey: string;
  readonly traceId: string;
  readonly feature?: string;
  readonly slot?: string;
  readonly panelId?: string;
}

/** An authorized call, ready for {@link executeAction}. */
export interface PreparedAction {
  readonly action: RegisteredAction;
  readonly input: JsonValue;
  readonly inputDigest: string;
  readonly call: ActionCall;
  readonly granted: unknown;
  readonly started: number;
}

interface Failure {
  readonly code: ActionErrorCode;
  readonly outcome: ActionOutcome;
  readonly log: string;
}

function clock(deps: ActionDependencies): number {
  return (deps.now ?? Date.now)();
}

async function audit(
  deps: ActionDependencies,
  action: string,
  actionVersion: string | null,
  call: ActionCall,
  inputDigest: string | null,
  started: number,
  outcome: ActionOutcome,
  extra: { readonly code?: ActionErrorCode; readonly diagnosticId?: string } = {},
): Promise<void> {
  if (!deps.onAudit) return;
  const finished = clock(deps);
  const event: ActionAuditEvent = {
    type: 'adaptive.action',
    action,
    actionVersion,
    outcome,
    ...(extra.code === undefined ? {} : { code: extra.code }),
    actor: { id: call.context.actor.id, roles: [...call.context.actor.roles] },
    scope: {
      appId: deps.appId,
      environment: deps.environment,
      tenantId: call.context.tenantId,
      feature: call.feature ?? null,
      slot: call.slot ?? null,
      panelId: call.panelId ?? null,
    },
    inputDigest,
    idempotencyKey: call.idempotencyKey,
    traceId: call.traceId,
    at: new Date(finished).toISOString(),
    durationMs: Math.max(0, finished - started),
    ...(extra.diagnosticId === undefined ? {} : { diagnosticId: extra.diagnosticId }),
  };
  try {
    await deps.onAudit(event);
  } catch (error) {
    // The outcome stands (an effect may already be committed); the gap is logged loudly.
    deps.logger.error('adaptive.action.audit_failed', {
      traceId: call.traceId,
      action,
      outcome,
      detail: describeError(error),
    });
  }
}

/** Audits and logs a refused or failed call, then returns the error to throw. */
async function fail(
  deps: ActionDependencies,
  action: string,
  actionVersion: string | null,
  call: ActionCall,
  inputDigest: string | null,
  started: number,
  failure: Failure,
): Promise<ActionError> {
  const serverSide =
    failure.outcome === 'failed' ||
    failure.outcome === 'timed_out' ||
    failure.outcome === 'unavailable';
  const diagnosticId = serverSide ? newDiagnosticId() : undefined;
  const fields = {
    traceId: call.traceId,
    diagnosticId,
    action,
    feature: call.feature,
    slot: call.slot,
    code: failure.code,
    outcome: failure.outcome,
    detail: failure.log,
  };
  if (serverSide) deps.logger.error('adaptive.action.failed', fields);
  else deps.logger.info('adaptive.action.refused', fields);
  await audit(deps, action, actionVersion, call, inputDigest, started, failure.outcome, {
    code: failure.code,
    ...(diagnosticId === undefined ? {} : { diagnosticId }),
  });
  return new ActionError(
    action,
    failure.code,
    call.traceId,
    `action ${action}: ${failure.code}`,
    diagnosticId,
  );
}

function argsFor(prepared: Omit<PreparedAction, 'granted' | 'started'>, signal: AbortSignal) {
  const { call } = prepared;
  return {
    tenantId: call.context.tenantId,
    actor: call.context.actor,
    context: call.context,
    host: call.host,
    input: prepared.input,
    feature: call.feature,
    slot: call.slot,
    traceId: call.traceId,
    signal,
  };
}

class Timeout extends Error {}

/**
 * Validates the call and runs the host's `authorize`. Nothing is stored and `run` is not called.
 *
 * @throws {ActionError} `unknown_action`, `action_unavailable`, `invalid_action_input`,
 *   `action_denied` or `action_failed` (authorize threw or timed out); each one audited
 */
export async function prepareAction(
  deps: ActionDependencies,
  name: string,
  rawInput: unknown,
  call: ActionCall,
): Promise<PreparedAction> {
  const started = clock(deps);
  const { context } = call;
  if (
    typeof context !== 'object' ||
    context === null ||
    typeof context.tenantId !== 'string' ||
    typeof context.actor !== 'object' ||
    context.actor === null ||
    typeof context.actor.id !== 'string' ||
    !Array.isArray(context.actor.roles)
  ) {
    throw new TypeError('context must be { tenantId, actor: { id, roles } } from your session');
  }
  const action = deps.actions.get(name);
  let input: JsonValue | undefined;
  let inputDigest: string | null = null;
  try {
    input = toJsonData(rawInput);
    inputDigest = digestJson(input);
  } catch (error) {
    if (!(error instanceof NotJsonError)) throw error;
  }
  const refuse = (failure: Failure) =>
    fail(deps, name, action?.version ?? null, call, inputDigest, started, failure);

  if (!action) {
    throw await refuse({
      code: 'unknown_action',
      outcome: 'invalid_input',
      log: 'not registered',
    });
  }
  if (!deps.onAudit || !deps.idempotency) {
    const missing = deps.onAudit ? 'storage' : 'onAudit';
    throw await refuse({
      code: 'action_unavailable',
      outcome: 'unavailable',
      log: `createAdaptiveServer({ ${missing} }) is not configured; actions fail closed`,
    });
  }
  if (!KEY_PATTERN.test(call.idempotencyKey)) {
    throw await refuse({
      code: 'invalid_action_input',
      outcome: 'invalid_input',
      log: 'idempotency key malformed',
    });
  }
  if (input === undefined || inputDigest === null) {
    throw await refuse({
      code: 'invalid_action_input',
      outcome: 'invalid_input',
      log: 'input is not JSON',
    });
  }
  const problems = action.input.check(input);
  if (problems) {
    throw await refuse({
      code: 'invalid_action_input',
      outcome: 'invalid_input',
      log: problems.join('; '),
    });
  }

  const base = { action, input, inputDigest, call };
  let allowed: unknown;
  try {
    allowed = await withTimeout(
      action.timeoutMs,
      async (signal) => action.authorize(argsFor(base, signal)),
      () => new Timeout(),
    );
  } catch (error) {
    throw await refuse({
      code: 'action_failed',
      outcome: 'failed',
      log:
        error instanceof Timeout
          ? 'authorize timed out'
          : `authorize threw ${describeError(error)}`,
    });
  }
  // Exactly `true`, or a grant made by `authorized(value)`; nothing else allows.
  if (allowed !== true && !Authorized.is(allowed)) {
    throw await refuse({ code: 'action_denied', outcome: 'denied', log: 'authorize refused' });
  }
  return { ...base, granted: allowed === true ? undefined : allowed.value, started };
}

/**
 * Runs an authorized call at most once per (app, env, tenant, action, key): replays a stored
 * result, refuses a key in use, else claims the key, runs `run`, validates and stores its output.
 *
 * - `run` throws: the key is released (a retry with the same key runs again).
 * - `run` times out, or returns output that fails the schema: the effect may have happened, so
 *   the key stays claimed until its lease expires (`timeoutMs` + 60 s) and retries get
 *   `action_in_progress` until then.
 *
 * @throws {ActionError} audited
 */
export async function executeAction(
  deps: ActionDependencies,
  prepared: PreparedAction,
): Promise<JsonValue> {
  const { action, call, inputDigest, started } = prepared;
  const refuse = (failure: Failure) =>
    fail(deps, action.name, action.version, call, inputDigest, started, failure);
  const store = deps.idempotency;
  if (!store) {
    throw await refuse({
      code: 'action_unavailable',
      outcome: 'unavailable',
      log: 'storage is not configured',
    });
  }
  const scope: IdempotencyScope = {
    appId: deps.appId,
    environment: deps.environment,
    tenantId: call.context.tenantId,
    action: action.name,
    key: call.idempotencyKey,
  };
  const actorId = call.context.actor.id;

  let claim;
  try {
    claim = await store.claim(
      scope,
      {
        state: 'pending',
        actorId,
        inputDigest,
        expiresAt: clock(deps) + action.timeoutMs + LEASE_MARGIN_MS,
      },
      clock(deps),
    );
  } catch (error) {
    throw await refuse({
      code: 'action_unavailable',
      outcome: 'unavailable',
      log: `idempotency store ${describeError(error)}`,
    });
  }
  if (claim.state === 'existing') {
    const { entry } = claim;
    if (entry.actorId !== actorId || entry.inputDigest !== inputDigest) {
      throw await refuse({
        code: 'idempotency_conflict',
        outcome: 'conflict',
        log: 'key used with other input or by another actor',
      });
    }
    if (entry.state === 'pending') {
      throw await refuse({
        code: 'action_in_progress',
        outcome: 'conflict',
        log: 'a call with this key is running',
      });
    }
    await audit(deps, action.name, action.version, call, inputDigest, started, 'replayed');
    return entry.output ?? null;
  }

  let result: unknown;
  try {
    result = await withTimeout(
      action.timeoutMs,
      async (signal) =>
        action.run({
          ...argsFor(prepared, signal),
          authorized: prepared.granted,
          idempotencyKey: call.idempotencyKey,
        }),
      () => new Timeout(),
    );
  } catch (error) {
    if (error instanceof Timeout) {
      throw await refuse({ code: 'action_timeout', outcome: 'timed_out', log: 'run timed out' });
    }
    try {
      await store.release(scope, claim.version);
    } catch (releaseError) {
      deps.logger.warn('adaptive.action.release_failed', {
        traceId: call.traceId,
        action: action.name,
        detail: describeError(releaseError),
      });
    }
    throw await refuse({
      code: 'action_failed',
      outcome: 'failed',
      log: `run threw ${describeError(error)}`,
    });
  }

  let output: JsonValue;
  try {
    output = toJsonData(result === undefined ? null : result);
  } catch (error) {
    throw await refuse({
      code: 'action_failed',
      outcome: 'failed',
      log: `output is not JSON: ${describeError(error)}`,
    });
  }
  const problems = action.output.check(output);
  if (problems) {
    throw await refuse({
      code: 'action_failed',
      outcome: 'failed',
      log: `invalid output: ${problems.join('; ')}`,
    });
  }

  try {
    const stored = await store.complete(scope, claim.version, {
      state: 'completed',
      actorId,
      inputDigest,
      expiresAt: clock(deps) + IDEMPOTENCY_TTL_MS,
      output,
    });
    if (!stored) throw new Error('the claimed entry changed');
  } catch (error) {
    // The effect is committed; only the replay record is missing (logged, not hidden).
    deps.logger.error('adaptive.action.result_not_stored', {
      traceId: call.traceId,
      action: action.name,
      detail: describeError(error),
    });
  }
  await audit(deps, action.name, action.version, call, inputDigest, started, 'succeeded');
  return output;
}

/** {@link prepareAction} then {@link executeAction}. */
export async function invokeAction(
  deps: ActionDependencies,
  name: string,
  input: unknown,
  call: ActionCall,
): Promise<JsonValue> {
  return executeAction(deps, await prepareAction(deps, name, input, call));
}

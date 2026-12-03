/**
 * Host actions (spec §4.2, §4.5): typed, host-authorized, idempotent, audited
 * operations a user triggers from a feature panel (form `thenAction`, `button`) or host code.
 *
 * One call: input → JSON copy + input schema → host `authorize` (exactly `true` or
 * `authorized(value)`) → idempotency claim per (app, env, tenant, action, key) → `run` with a
 * deadline → output schema → stored result (24 h) → audit event. The call is split in two
 * ({@link prepareAction}: everything up to `authorize`; {@link executeAction}: the rest) so the
 * submit route can refuse an unauthorized action before it writes a record.
 *
 * Every call of a registered action with JSON input, also a refused or failed one, emits one
 * protocol `action-audit-event` through the host's `onAudit`: the actor, action, trigger, a
 * SHA-256 digest of the canonical input (never the input), outcome, problem code and trace id.
 * Without `onAudit` or `storage`, actions fail closed (`action_unavailable`).
 */

import { canonicalBytes, digestJson } from '@adaptive/protocol';
import type { ActionAuditEvent, ActionTrigger } from '@adaptive/protocol';

import { withTimeout } from './async.ts';
import { Authorized } from './authorized.ts';
import { newDiagnosticId } from './context.ts';
import type { TrustedContext } from './context.ts';
import { ActionError } from './errors.ts';
import type { ActionErrorCode } from './errors.ts';
import { IDEMPOTENCY_TTL_MS, QuotaExceededError, stateAt } from './idempotency.ts';
import type { IdempotencyEntry, IdempotencyPort, IdempotencyScope } from './idempotency.ts';
import { NotJsonError, toJsonData } from './json-data.ts';
import type { JsonValue } from './json-data.ts';
import { describeError } from './logger.ts';
import type { AdaptiveLogger } from './logger.ts';
import type { RegisteredAction } from './registry.ts';

export { IDEMPOTENCY_TTL_MS };
/**
 * Largest stored output (RFC 8785 canonical bytes), so an entry stays well below the adapters'
 * 128 KiB value limit. A larger output is returned to its caller, but its key is recorded as
 * `unknown`: a replay cannot return it, and must not run the action again.
 */
export const MAX_STORED_OUTPUT_BYTES: number = 64 * 1024;
/** Attempts to store a result before falling back to `unknown`. */
const COMPLETE_ATTEMPTS = 3;
/** A running call holds its key this long beyond its deadline (a crashed process frees it). */
const LEASE_MARGIN_MS = 60_000;
export const DEFAULT_ACTION_TIMEOUT_MS: number = 10_000;
export const MAX_ACTION_TIMEOUT_MS: number = 60_000;
/** Keys: protocol `idempotencyKey` (32 lower-case hex), from host code and the submit route alike. */
const KEY_PATTERN = /^[0-9a-f]{32}$/;

/**
 * How a call ended, in the SDK's logs. The audit event's protocol `outcome` folds the last four
 * into `failed` and keeps the difference in `code`.
 *
 * - `succeeded`: `run` ran and its result was stored
 * - `replayed`: the key's stored result was returned; `run` did not run again
 * - `denied`: `authorize` did not allow the call
 * - `invalid_input`: input or key rejected before `authorize`
 * - `conflict`: the key is in use (running, used with other input or by another actor, or its
 *   outcome is unknown)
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

/** The protocol outcome of each SDK outcome. */
const AUDIT_OUTCOME: Readonly<Record<ActionOutcome, ActionAuditEvent['outcome']>> = {
  succeeded: 'succeeded',
  replayed: 'replayed',
  denied: 'denied',
  invalid_input: 'invalid_input',
  conflict: 'failed',
  failed: 'failed',
  timed_out: 'failed',
  unavailable: 'failed',
};

/**
 * Receives one protocol `action-audit-event` per action call (`protocol/README.md`,
 * "Submitting"), for the host's own audit log. Never contains raw input.
 */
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
  /** The form or button that triggered the call (submit route only). */
  readonly trigger?: { readonly kind: ActionTrigger['kind']; readonly id: string };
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

/** The panel control that triggered `call`, when it came from the submit route. */
function triggerOf(call: ActionCall): ActionTrigger | undefined {
  const { feature, slot, panelId, trigger } = call;
  if (feature === undefined || slot === undefined || panelId === undefined || !trigger) {
    return undefined;
  }
  return { feature, slot, panelId, kind: trigger.kind, id: trigger.id };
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
  // An unknown action name or input that is not JSON is a host programming error before any
  // action identity or input exists: logged as a refusal, but there is nothing to audit.
  if (actionVersion === null || inputDigest === null) return;
  const finished = clock(deps);
  const trigger = triggerOf(call);
  const event: ActionAuditEvent = {
    appId: deps.appId,
    environment: deps.environment,
    tenantId: call.context.tenantId,
    actorId: call.context.actor.id,
    action,
    actionVersion,
    ...(trigger ? { trigger } : {}),
    inputDigest,
    idempotencyKey: call.idempotencyKey,
    outcome: AUDIT_OUTCOME[outcome],
    ...(extra.code === undefined ? {} : { code: extra.code }),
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
 * - `run` may have committed its effect but no result can be replayed (WP-P2R finding 3): it
 *   timed out, returned output that is not JSON or fails the schema, returned output too large
 *   to store, or storing the result failed. The key never falls back to "absent" while it is
 *   retained (24 h): it is `unknown` (stored at once when storage allows it, else when the
 *   pending lease of `timeoutMs` + 60 s runs out), and retries get `action_in_progress` during
 *   the lease and `action_outcome_unknown` after it, audited, never a second `run`.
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
    tenantId: call.context.tenantId,
    action: action.name,
    key: call.idempotencyKey,
  };
  const actorId = call.context.actor.id;

  const unknownEntry = (): IdempotencyEntry => ({
    state: 'unknown',
    actorId,
    inputDigest,
    expiresAt: clock(deps) + IDEMPOTENCY_TTL_MS,
  });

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
    if (error instanceof QuotaExceededError) {
      throw await refuse({
        code: 'action_quota_exceeded',
        outcome: 'unavailable',
        log: error.message,
      });
    }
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
    const state = stateAt(entry, clock(deps));
    if (state === 'pending') {
      throw await refuse({
        code: 'action_in_progress',
        outcome: 'conflict',
        log: 'a call with this key is running',
      });
    }
    if (state === 'unknown') {
      throw await refuse({
        code: 'action_outcome_unknown',
        outcome: 'conflict',
        log: 'a call with this key may have taken effect; its result was not stored',
      });
    }
    await audit(deps, action.name, action.version, call, inputDigest, started, 'replayed');
    return entry.output ?? null;
  }
  const { version } = claim;

  /**
   * Stores the call's final entry: retried a few times, then `unknown` as a last resort. If even
   * that fails, the pending lease turns into `unknown` when it runs out (never "absent").
   */
  const finalize = async (entry: IdempotencyEntry, reason: string): Promise<void> => {
    const attempts: IdempotencyEntry[] = Array.from({ length: COMPLETE_ATTEMPTS }, () => entry);
    if (entry.state !== 'unknown') attempts.push(unknownEntry());
    let detail = '';
    for (const candidate of attempts) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- retries, one after the other
        if (await store.complete(scope, version, candidate)) {
          if (candidate.state === 'unknown') {
            deps.logger.error('adaptive.action.outcome_unknown', {
              traceId: call.traceId,
              action: action.name,
              reason,
            });
          }
          return;
        }
        detail = 'the claimed entry changed';
        break;
      } catch (error) {
        detail = describeError(error);
      }
    }
    // The effect may be committed; only the replay record is missing (logged, not hidden).
    deps.logger.error('adaptive.action.result_not_stored', {
      traceId: call.traceId,
      action: action.name,
      reason,
      fallback: 'the key is unknown once its lease runs out',
      detail,
    });
  };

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
      // `run` may still commit: the pending lease keeps the key, then it is `unknown`.
      throw await refuse({ code: 'action_timeout', outcome: 'timed_out', log: 'run timed out' });
    }
    try {
      await store.release(scope, version);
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

  // `run` returned: its effect may be committed from here on, whatever happens next.
  let output: JsonValue;
  try {
    output = toJsonData(result === undefined ? null : result);
  } catch (error) {
    await finalize(unknownEntry(), 'output is not JSON');
    throw await refuse({
      code: 'action_failed',
      outcome: 'failed',
      log: `output is not JSON: ${describeError(error)}`,
    });
  }
  const problems = action.output.check(output);
  if (problems) {
    await finalize(unknownEntry(), 'invalid output');
    throw await refuse({
      code: 'action_failed',
      outcome: 'failed',
      log: `invalid output: ${problems.join('; ')}`,
    });
  }

  // Whether an output fits storage is known only once `run` returned (a schema does not bound
  // its serialized size), so an oversized one is recorded as `unknown`, never run again.
  const size = canonicalBytes(output).byteLength;
  if (size > MAX_STORED_OUTPUT_BYTES) {
    deps.logger.error('adaptive.action.output_too_large', {
      traceId: call.traceId,
      action: action.name,
      bytes: size,
      limit: MAX_STORED_OUTPUT_BYTES,
    });
    await finalize(unknownEntry(), 'output too large to store');
  } else {
    await finalize(
      {
        state: 'completed',
        actorId,
        inputDigest,
        expiresAt: clock(deps) + IDEMPOTENCY_TTL_MS,
        output,
      },
      'result not stored',
    );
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

/**
 * Guard evaluation (ADR-0006, draft §1 `POST /v1/evaluate-guard`). Fails closed: the only path
 * to `allowed: true` is a 200 response with a valid response MAC for this request whose body is
 * a schema-valid `evaluation-outcome` with `outcome: "allowed"` and the request's traceId,
 * received before the deadline. Everything else
 * — including bugs in this module — becomes an `unavailable` decision. This function never
 * throws and never rejects.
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
import type { GuardEnvelope } from '@adaptive/protocol';

import { deadlineClock } from './clock.ts';
import { buildHostContext, isTraceId, newTraceId } from './context.ts';
import type { TrustedContext } from './context.ts';
import type { GuardDecision, SdkUnavailableDecision, SdkUnavailableKind } from './errors.ts';
import { NotJsonError, isJsonObject, toJsonData } from './json-data.ts';
import type { JsonObject } from './json-data.ts';
import { describeError } from './logger.ts';
import type { AdaptiveLogger } from './logger.ts';
import type { RegisteredHook } from './registry.ts';
import { awaitWarmUp, callRuntime } from './runtime-client.ts';
import type { ResolvedRuntime, RuntimeCallFailureKind } from './runtime-client.ts';

/** Per-call options of {@link AdaptiveServer.evaluateGuard}. */
export interface GuardCallOptions {
  /** Tenant and actor from the host's verified session. Authoritative for the actor. */
  readonly context: TrustedContext;
  /**
   * Overall deadline in ms for this call, including validation and the runtime round trip.
   * Capped at the hook's registered `deadlineMs` (≤ 100). Invalid values use the hook's.
   */
  readonly deadlineMs?: number;
  /** Cancels the evaluation; the decision is then `unavailable` / `cancelled`. */
  readonly signal?: AbortSignal;
  /** W3C trace-id to propagate (32 lowercase hex). A fresh one is generated if absent or invalid. */
  readonly traceId?: string;
}

export interface GuardDependencies {
  readonly appId: string;
  readonly environment: string;
  readonly runtime: ResolvedRuntime | undefined;
  readonly hooks: ReadonlyMap<string, RegisteredHook>;
  readonly logger: Required<AdaptiveLogger>;
  /**
   * The connection warm-up started at construction while it is still running, else `undefined`.
   * Settles within `WARM_UP_TIMEOUT_MS` and never rejects.
   */
  readonly pendingWarmUp?: () => Promise<unknown> | undefined;
}

const RUNTIME_FAILURE_KINDS: Readonly<Record<RuntimeCallFailureKind, SdkUnavailableKind>> = {
  timeout: 'timeout',
  cancelled: 'cancelled',
  unreachable: 'runtime_unreachable',
  http_status: 'runtime_rejected',
  response_too_large: 'invalid_response',
  unauthenticated_response: 'unauthenticated_response',
};

class Unavailable extends Error {
  readonly kind: SdkUnavailableKind;
  readonly detail: string;

  constructor(kind: SdkUnavailableKind, detail: string) {
    super(detail);
    this.kind = kind;
    this.detail = detail;
  }
}

function effectiveDeadline(hook: RegisteredHook, requested: number | undefined): number {
  if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
    return Math.min(hook.deadlineMs, requested);
  }
  return hook.deadlineMs;
}

function buildEnvelope(
  deps: GuardDependencies,
  hook: RegisteredHook,
  input: unknown,
  options: GuardCallOptions,
  traceId: string,
): Uint8Array {
  let context: GuardEnvelope['context'];
  try {
    context = buildHostContext(deps.appId, deps.environment, options.context, traceId);
  } catch (error) {
    throw new Unavailable('invalid_input', `context: ${describeError(error)}`);
  }

  let data: JsonObject;
  try {
    const copy = toJsonData(input, DOCUMENTS['guard-envelope'].maxDepth - 1);
    if (!isJsonObject(copy)) throw new NotJsonError('', 'guard input must be an object');
    data = copy;
  } catch (error) {
    if (error instanceof NotJsonError) {
      const kind = error.code === 'too_deep' ? 'input_too_large' : 'invalid_input';
      throw new Unavailable(kind, `input ${error.message}`);
    }
    throw error;
  }

  const problems = hook.input.check(data);
  if (problems) throw new Unavailable('invalid_input', `input ${problems.join('; ')}`);

  const envelope: GuardEnvelope = {
    protocol: PROTOCOL_VERSION,
    hook: hook.name,
    hookVersion: hook.version,
    context,
    input: data,
  };
  try {
    validateValue('guard-envelope', envelope);
  } catch (error) {
    if (error instanceof ProtocolError)
      throw new Unavailable('invalid_input', `envelope ${error.message}`);
    throw error;
  }
  const bytes = canonicalBytes(envelope);
  try {
    checkLimits(bytes, DOCUMENTS['guard-envelope']);
  } catch (error) {
    if (error instanceof ProtocolError) throw new Unavailable('input_too_large', error.message);
    throw error;
  }
  return bytes;
}

async function evaluate(
  deps: GuardDependencies,
  hookName: string,
  input: unknown,
  options: GuardCallOptions,
  traceId: string,
  started: number,
): Promise<GuardDecision> {
  const hook = deps.hooks.get(hookName);
  if (!hook) throw new Unavailable('not_configured', `hook ${hookName} is not registered`);
  if (!deps.runtime) throw new Unavailable('not_configured', 'no runtime is configured');
  const deadline = started + effectiveDeadline(hook, options.deadlineMs);
  if (options.signal?.aborted) throw new Unavailable('cancelled', 'aborted by caller');

  const body = buildEnvelope(deps, hook, input, options, traceId);

  const result = await callRuntime(deps.runtime, {
    method: 'POST',
    path: '/v1/evaluate-guard',
    body,
    signed: true,
    deadline,
    maxResponseBytes: DOCUMENTS['evaluation-outcome'].maxBytes,
    signal: options.signal,
  });
  if (!result.ok) throw new Unavailable(RUNTIME_FAILURE_KINDS[result.kind], result.detail);

  let outcome;
  try {
    outcome = parseDocument('evaluation-outcome', result.body);
  } catch (error) {
    if (error instanceof ProtocolError) {
      throw new Unavailable('invalid_response', `evaluation-outcome ${error.message}`);
    }
    throw error;
  }
  if (outcome.traceId !== traceId) {
    throw new Unavailable(
      'invalid_response',
      'evaluation-outcome traceId does not match the request',
    );
  }
  if (deadlineClock().now() > deadline) {
    throw new Unavailable('timeout', 'deadline elapsed while parsing');
  }

  switch (outcome.outcome) {
    case 'allowed':
      return { ...outcome, allowed: true, source: 'runtime' };
    case 'denied':
      return { ...outcome, allowed: false, source: 'runtime' };
    case 'unavailable':
      return { ...outcome, allowed: false, source: 'runtime' };
    default:
      throw new Unavailable('invalid_response', 'unknown outcome');
  }
}

/**
 * Compiles the envelope and outcome validators now. Ajv compiles lazily, and a first compile can
 * take longer than a whole 100 ms guard budget, so registration pays it instead of the first
 * request.
 */
export function warmUpGuardValidators(): void {
  for (const name of ['guard-envelope', 'evaluation-outcome'] as const) {
    try {
      validateValue(name, {});
    } catch {
      // `{}` is invalid on purpose; only the compile matters.
    }
  }
}

/**
 * Evaluates the guards installed for `hookName` and returns a decision. Never throws.
 * See the module comment for the fail-closed rules.
 */
export async function evaluateGuard(
  deps: GuardDependencies,
  hookName: string,
  input: unknown,
  options: GuardCallOptions,
): Promise<GuardDecision> {
  // A fresh process's first call must not spend its budget loading the HTTP client and
  // connecting (integration report F1): let the construction-time warm-up finish first.
  await awaitWarmUp(deps.pendingWarmUp?.(), options?.signal);
  const clock = deadlineClock();
  const started = clock.now();
  const traceId = isTraceId(options?.traceId) ? options.traceId : newTraceId();
  let decision: GuardDecision;
  try {
    decision = await evaluate(deps, hookName, input, options ?? {}, traceId, started);
  } catch (error) {
    const unavailable: SdkUnavailableDecision =
      error instanceof Unavailable
        ? sdkUnavailable(error.kind, error.detail, traceId)
        : sdkUnavailable('internal_error', describeError(error), traceId);
    decision = unavailable;
  }
  const fields = {
    hook: hookName,
    traceId,
    outcome: decision.outcome,
    source: decision.source,
    generation: decision.generation,
    durationMs: clock.now() - started,
  };
  if (decision.outcome === 'unavailable') {
    // An unauthenticated answer means something other than the runtime is on its address.
    const level = decision.unavailable.kind === 'unauthenticated_response' ? 'error' : 'warn';
    deps.logger[level]('adaptive.guard.unavailable', {
      ...fields,
      kind: decision.unavailable.kind,
      detail: decision.source === 'sdk' ? decision.detail : undefined,
      reasons: decision.reasons.length,
    });
  } else if (decision.outcome === 'denied') {
    deps.logger.info('adaptive.guard.denied', { ...fields, reasons: decision.reasons.length });
  } else {
    deps.logger.debug('adaptive.guard.allowed', fields);
  }
  return decision;
}

function sdkUnavailable(
  kind: SdkUnavailableKind,
  detail: string,
  traceId: string,
): SdkUnavailableDecision {
  return {
    allowed: false,
    source: 'sdk',
    outcome: 'unavailable',
    unavailable: { kind },
    reasons: [],
    generation: null,
    traceId,
    detail,
  };
}

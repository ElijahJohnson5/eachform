import type {
  AllowedOutcome,
  DeniedOutcome,
  DenialReason,
  UnavailableKind,
  UnavailableOutcome,
} from '@adaptive/protocol';

/**
 * Why the SDK itself could not obtain a valid runtime decision. Every kind blocks like a denial.
 *
 * - `timeout`: the overall deadline elapsed (SDK-side), before or during the runtime call
 * - `cancelled`: the caller's AbortSignal fired
 * - `invalid_input`: guard input or trusted context failed validation before sending; nothing
 *   was sent
 * - `input_too_large`: the envelope exceeds 64 KiB or the depth limit; nothing was sent
 * - `not_configured`: no runtime is configured, or the hook is not registered
 * - `runtime_unreachable`: connection refused/reset, DNS or TLS failure
 * - `runtime_rejected`: the runtime answered with a status other than 200 (401, 400, 503, ...)
 * - `invalid_response`: the body was too large, not protocol JSON, not a valid
 *   `evaluation-outcome`, or carried a different traceId
 * - `unauthenticated_response`: a 200 whose response MAC (`x-adaptive-response-signature`) is
 *   missing or does not verify for this request. Something other than the runtime answered (a
 *   process on its port, a DNS entry, a proxy, an on-path peer), or the runtime holds another
 *   key. SDK-only: the runtime never produces it, so it is not a protocol `UnavailableKind`.
 *   Logged at `error`.
 * - `internal_error`: an unexpected error inside the SDK (a bug); still fails closed
 */
export type SdkUnavailableKind =
  | 'timeout'
  | 'cancelled'
  | 'invalid_input'
  | 'input_too_large'
  | 'not_configured'
  | 'runtime_unreachable'
  | 'runtime_rejected'
  | 'invalid_response'
  | 'unauthenticated_response'
  | 'internal_error';

/** The runtime allowed the operation. The only decision with `allowed: true`. */
export interface AllowedDecision extends AllowedOutcome {
  readonly allowed: true;
  readonly source: 'runtime';
}

/** At least one installed guard denied. */
export interface DeniedDecision extends DeniedOutcome {
  readonly allowed: false;
  readonly source: 'runtime';
}

/** The runtime reported that no valid decision exists (trap, guard timeout, ...). */
export interface RuntimeUnavailableDecision extends UnavailableOutcome {
  readonly allowed: false;
  readonly source: 'runtime';
}

/** The SDK could not get a valid decision from the runtime. Fails closed. */
export interface SdkUnavailableDecision {
  readonly allowed: false;
  readonly source: 'sdk';
  readonly outcome: 'unavailable';
  readonly unavailable: { readonly kind: SdkUnavailableKind };
  readonly reasons: readonly DenialReason[];
  /** No installation generation is known when the SDK decides. */
  readonly generation: null;
  readonly traceId: string;
  /** Short diagnostic for server logs (HTTP status, error code, failing path). No payloads. */
  readonly detail: string;
}

/**
 * Result of {@link AdaptiveServer.evaluateGuard}: the runtime's `evaluation-outcome` plus
 * `allowed` and `source`. `allowed` is `true` only for a schema-valid `allowed` outcome from
 * the runtime whose traceId matches the request.
 */
export type GuardDecision =
  | AllowedDecision
  | DeniedDecision
  | RuntimeUnavailableDecision
  | SdkUnavailableDecision;

/** Any `unavailable` decision. */
export type UnavailableDecision = RuntimeUnavailableDecision | SdkUnavailableDecision;

/** `UnavailableKind` from the protocol or from the SDK. */
export type AnyUnavailableKind = UnavailableKind | SdkUnavailableKind;

/** Base class for errors thrown by {@link AdaptiveServer.assertAllowed}. */
export class GuardBlockedError extends Error {
  readonly hook: string;
  readonly traceId: string;
  readonly decision: DeniedDecision | UnavailableDecision;

  constructor(hook: string, decision: DeniedDecision | UnavailableDecision, message: string) {
    super(message);
    this.name = 'GuardBlockedError';
    this.hook = hook;
    this.traceId = decision.traceId;
    this.decision = decision;
  }

  /** Denial reasons (feature, reasonCode, message). May be empty for `unavailable`. */
  get reasons(): readonly DenialReason[] {
    return this.decision.reasons;
  }
}

/** One or more installed guards denied the operation. Show `reasons` to the user. */
export class GuardDeniedError extends GuardBlockedError {
  declare readonly decision: DeniedDecision;

  constructor(hook: string, decision: DeniedDecision) {
    super(hook, decision, `guard ${hook} denied the operation (trace ${decision.traceId})`);
    this.name = 'GuardDeniedError';
  }
}

/** No valid guard decision could be obtained; the operation is blocked (fail closed). */
export class GuardUnavailableError extends GuardBlockedError {
  declare readonly decision: UnavailableDecision;

  constructor(hook: string, decision: UnavailableDecision) {
    super(
      hook,
      decision,
      `guard ${hook} is unavailable (${decision.unavailable.kind}); the operation is blocked (trace ${decision.traceId})`,
    );
    this.name = 'GuardUnavailableError';
  }

  /** Why no decision exists. */
  get kind(): AnyUnavailableKind {
    return this.decision.unavailable.kind;
  }
}

/** Invalid `createAdaptiveServer` options or registration. Thrown at startup, never per request. */
export class AdaptiveConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdaptiveConfigError';
  }
}

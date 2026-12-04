import type {
  AllowedOutcome,
  DeniedOutcome,
  DenialReason,
  UnavailableKind,
  UnavailableOutcome,
} from '@eachform/protocol';

import type { GuardReceipt } from './guard-fleet.ts';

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
 * - `unauthenticated_response`: a 200 whose response MAC (`x-eachform-response-signature`) is
 *   missing or does not verify for this request. Something other than the runtime answered (a
 *   process on its port, a DNS entry, a proxy, an on-path peer), or the runtime holds another
 *   key. SDK-only: the runtime never produces it, so it is not a protocol `UnavailableKind`.
 *   Logged at `error`.
 * - `internal_error`: an unexpected error inside the SDK (a bug); still fails closed
 * - `enforcement_fenced`: the host's own enforcement state for a mandatory guard refused the
 *   operation (a rollout in progress or blocked, a suspension, or a receipt that does not prove
 *   the current rules ran; ADR-0021). Raised by the host through `GuardFenceError`.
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
  | 'internal_error'
  | 'enforcement_fenced';

/** The runtime allowed the operation. */
export interface RuntimeAllowedDecision extends AllowedOutcome {
  readonly allowed: true;
  readonly source: 'runtime';
  /** For a call with `member` (a guard fleet, ADR-0021): the member's evaluation receipt. */
  readonly receipt?: GuardReceipt;
}

/**
 * The runtime was down (see {@link RuntimeOutageKind}), and the cached signed installation
 * index proves that the tenant has no guard on the hook, so the operation proceeds as the runtime
 * would have let it (ADR-0008, "Runtime outage and tenants without guards"). Only with
 * `installationIndex` configured (opt-in). Logged as `eachform.guard.outage_bypass`.
 */
export interface IndexAllowedDecision {
  readonly allowed: true;
  readonly source: 'installation-index';
  readonly outcome: 'allowed';
  readonly reasons: readonly DenialReason[];
  /** Generation of the installation index that proved the absence of guards. */
  readonly generation: number;
  readonly traceId: string;
  /** Why the runtime gave no answer, for logs. */
  readonly outage: { readonly kind: RuntimeOutageKind; readonly detail: string };
}

/**
 * The SDK-side failures that count as a runtime outage for the installation-index bypass: no
 * connection (`runtime_unreachable`), no complete answer before the deadline (`timeout`), a 5xx
 * (`runtime_rejected`, except the runtime's own authenticated `installation_state_unknown`) or a
 * 200 without a valid response MAC (`unauthenticated_response`).
 */
export type RuntimeOutageKind = Extract<
  SdkUnavailableKind,
  'runtime_unreachable' | 'timeout' | 'runtime_rejected' | 'unauthenticated_response'
>;

/** The operation may proceed: `allowed: true`. */
export type AllowedDecision = RuntimeAllowedDecision | IndexAllowedDecision;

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
 * Result of {@link EachformServer.evaluateGuard}: the runtime's `evaluation-outcome` plus
 * `allowed` and `source`. `allowed` is `true` only for a schema-valid `allowed` outcome from
 * the runtime whose traceId matches the request, or (with `installationIndex` configured) for a
 * runtime outage during which the signed installation index proves the tenant has no guard on the
 * hook (`source: 'installation-index'`).
 */
export type GuardDecision =
  | RuntimeAllowedDecision
  | IndexAllowedDecision
  | DeniedDecision
  | RuntimeUnavailableDecision
  | SdkUnavailableDecision;

/** Any `unavailable` decision. */
export type UnavailableDecision = RuntimeUnavailableDecision | SdkUnavailableDecision;

/** `UnavailableKind` from the protocol or from the SDK. */
export type AnyUnavailableKind = UnavailableKind | SdkUnavailableKind;

/** A denial reason with defaults filled in, as shown to users and API clients. */
export interface BlockReason {
  /** Feature whose guard denied, e.g. `installation-compliance`. */
  readonly feature: string;
  /** Machine-readable reason, e.g. `compliance.photos_missing` (`blocked` if the guard gave none). */
  readonly code: string;
  /** Text for the user, from the guard (a generic sentence if it gave none). */
  readonly message: string;
}

/**
 * RFC 9457 problem details for a blocked operation (`application/problem+json`), plus the
 * stable `code`, the `reasons` and the `traceId`. Contains no runtime URL, key, unavailable kind
 * or other internal detail, so it can go to any API client.
 */
export interface GuardProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: 422 | 503;
  readonly detail: string;
  readonly code: string;
  readonly reasons: readonly BlockReason[];
  readonly traceId: string;
}

/** Host-chosen error codes for one hook (`hook(name, { errorCodes })`; not in the contract). */
export interface GuardErrorCodes {
  /** Default `guard_denied`. */
  readonly denied?: string;
  /** Default `guard_unavailable`. */
  readonly unavailable?: string;
}

const DEFAULT_REASON_MESSAGE = 'Blocked by a rule installed for this account.';
const UNAVAILABLE_DETAIL =
  'The rules for this operation could not be checked, so it was not carried out. Try again later.';

/**
 * Base class for errors thrown by {@link EachformServer.assertAllowed}. Map it to your own
 * response in a few lines:
 *
 * ```ts
 * if (error instanceof GuardBlockedError) return error.toResponse(); // 422 or 503, problem+json
 * ```
 */
export abstract class GuardBlockedError extends Error {
  readonly hook: string;
  readonly traceId: string;
  readonly decision: DeniedDecision | UnavailableDecision;
  /** Stable machine-readable code (`guard_denied`/`guard_unavailable` or the hook's `errorCodes`). */
  readonly code: string;
  /** Suggested HTTP status: 422 for a denial (fix the input), 503 when unavailable (retry later). */
  abstract readonly status: 422 | 503;

  constructor(
    hook: string,
    decision: DeniedDecision | UnavailableDecision,
    message: string,
    code: string,
  ) {
    super(message);
    this.name = 'GuardBlockedError';
    this.hook = hook;
    this.traceId = decision.traceId;
    this.decision = decision;
    this.code = code;
  }

  /** Raw denial reasons (feature, reasonCode?, message?). Empty for most `unavailable` errors. */
  get reasons(): readonly DenialReason[] {
    return this.decision.reasons;
  }

  /** Denial reasons with defaults filled in, safe to show and to return from an API. */
  get blockReasons(): readonly BlockReason[] {
    return this.decision.reasons.map((reason) => ({
      feature: reason.feature,
      code: reason.reasonCode ?? 'blocked',
      message: reason.message ?? DEFAULT_REASON_MESSAGE,
    }));
  }

  /** One sentence for the user: the denial messages, or "could not be checked, try later". */
  abstract get detail(): string;

  /** Problem details (RFC 9457) for an API response; `overrides` replace title or detail. */
  toProblemDetails(
    overrides: { readonly title?: string; readonly detail?: string; readonly type?: string } = {},
  ): GuardProblemDetails {
    return {
      type: overrides.type ?? 'about:blank',
      title: overrides.title ?? (this.status === 422 ? 'Blocked by a rule' : 'Rules unavailable'),
      status: this.status,
      detail: overrides.detail ?? this.detail,
      code: this.code,
      reasons: this.blockReasons,
      traceId: this.traceId,
    };
  }

  /** {@link toProblemDetails} as a Web `Response` (`application/problem+json`, `no-store`). */
  toResponse(
    overrides: { readonly title?: string; readonly detail?: string; readonly type?: string } = {},
  ): Response {
    return new Response(JSON.stringify(this.toProblemDetails(overrides)), {
      status: this.status,
      headers: {
        'content-type': 'application/problem+json',
        'cache-control': 'no-store',
      },
    });
  }
}

/** One or more installed guards denied the operation. Show `detail` or `blockReasons` to the user. */
export class GuardDeniedError extends GuardBlockedError {
  declare readonly decision: DeniedDecision;
  readonly status = 422 as const;

  constructor(hook: string, decision: DeniedDecision, code = 'guard_denied') {
    super(hook, decision, `guard ${hook} denied the operation (trace ${decision.traceId})`, code);
    this.name = 'GuardDeniedError';
  }

  get detail(): string {
    return this.blockReasons.map((reason) => reason.message).join('; ');
  }
}

/** No valid guard decision could be obtained; the operation is blocked (fail closed). */
export class GuardUnavailableError extends GuardBlockedError {
  declare readonly decision: UnavailableDecision;
  readonly status = 503 as const;

  constructor(hook: string, decision: UnavailableDecision, code = 'guard_unavailable') {
    super(
      hook,
      decision,
      `guard ${hook} is unavailable (${decision.unavailable.kind}); the operation is blocked (trace ${decision.traceId})`,
      code,
    );
    this.name = 'GuardUnavailableError';
  }

  /** Why no decision exists (for logs and support; not part of the problem details). */
  get kind(): AnyUnavailableKind {
    return this.decision.unavailable.kind;
  }

  get detail(): string {
    return UNAVAILABLE_DETAIL;
  }
}

/** Invalid `createEachformServer` options or registration. Thrown at startup, never per request. */
export class EachformConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EachformConfigError';
  }
}

/**
 * RFC 9457 problem details as the SDK's routes and {@link ActionError} produce them: the stable
 * `code`, the request's `traceId` and, for server-side failures, a `diagnosticId` to quote to
 * support. Never contains runtime URLs, credentials, stack traces, raw input or validation
 * messages (those stay in server logs).
 */
export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: string;
  readonly code: string;
  readonly traceId: string;
  readonly diagnosticId?: string;
}

/** `details` (plus `extra` members) as an `application/problem+json`, `no-store` response. */
export function problemResponse(
  details: ProblemDetails,
  extra: Readonly<Record<string, unknown>> = {},
  headers: Readonly<Record<string, string>> = {},
): Response {
  return new Response(JSON.stringify({ ...details, ...extra }), {
    status: details.status,
    headers: {
      'content-type': 'application/problem+json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  });
}

/**
 * Why a host action call did not succeed. Stable codes; the matching HTTP status is `status`.
 *
 * - `unknown_action` (404): no action of that name is registered
 * - `invalid_action_input` (422): the input is not JSON or fails the input schema, or the
 *   idempotency key is malformed
 * - `action_denied` (403): the host's `authorize` did not return exactly `true` or `authorized(…)`
 * - `idempotency_conflict` (409): the key was already used with other input or by another actor
 * - `action_in_progress` (409): a call with the same key is still running (retry later)
 * - `action_outcome_unknown` (409): a call with the same key may have taken effect, but its
 *   result was not stored (it timed out, its process stopped, or storage failed after `run`):
 *   the SDK will not run it again under this key; check your records before a new attempt
 * - `action_quota_exceeded` (429): the tenant holds its quota of stored action results
 * - `action_failed` (500): `authorize` or `run` threw, or `run` returned output that fails the
 *   output schema
 * - `action_timeout` (504): `run` did not finish within the action's `timeoutMs`; whether its
 *   effect happened is unknown, so the key is never run again (`action_in_progress`, then
 *   `action_outcome_unknown`)
 * - `action_unavailable` (503): no `onAudit` or `storage` is configured, or storage failed
 */
export type ActionErrorCode =
  | 'unknown_action'
  | 'invalid_action_input'
  | 'action_denied'
  | 'idempotency_conflict'
  | 'action_in_progress'
  | 'action_outcome_unknown'
  | 'action_quota_exceeded'
  | 'action_failed'
  | 'action_timeout'
  | 'action_unavailable';

const ACTION_ERRORS: Readonly<
  Record<ActionErrorCode, { status: number; title: string; detail: string }>
> = {
  unknown_action: { status: 404, title: 'Unknown action', detail: 'This action does not exist.' },
  invalid_action_input: {
    status: 422,
    title: 'Invalid action input',
    detail: 'The action input is not valid.',
  },
  action_denied: {
    status: 403,
    title: 'Action not allowed',
    detail: 'You are not allowed to do this.',
  },
  idempotency_conflict: {
    status: 409,
    title: 'Request key reused',
    detail: 'This request key was already used for a different request.',
  },
  action_in_progress: {
    status: 409,
    title: 'Action in progress',
    detail: 'The same request is still being processed. Try again shortly.',
  },
  action_outcome_unknown: {
    status: 409,
    title: 'Outcome unknown',
    detail:
      'This request may already have taken effect, but its result is unknown. Check before trying again.',
  },
  action_quota_exceeded: {
    status: 429,
    title: 'Too many actions',
    detail: 'Too many actions were recorded recently. Try again later.',
  },
  action_failed: {
    status: 500,
    title: 'Action failed',
    detail: 'The action could not be completed.',
  },
  action_timeout: {
    status: 504,
    title: 'Action timed out',
    detail: 'The action did not finish in time. It may still complete; check before retrying.',
  },
  action_unavailable: {
    status: 503,
    title: 'Action unavailable',
    detail: 'The action cannot run right now. Try again later.',
  },
};

/** A host action call that did not succeed. Map it with `toResponse()` (problem+json). */
export class ActionError extends Error {
  readonly action: string;
  readonly code: ActionErrorCode;
  readonly status: number;
  readonly traceId: string;
  /** Present for server-side failures (`action_failed`, `action_timeout`, `action_unavailable`). */
  readonly diagnosticId: string | undefined;

  constructor(
    action: string,
    code: ActionErrorCode,
    traceId: string,
    message: string,
    diagnosticId?: string,
  ) {
    super(message);
    this.name = 'ActionError';
    this.action = action;
    this.code = code;
    this.status = ACTION_ERRORS[code].status;
    this.traceId = traceId;
    this.diagnosticId = diagnosticId;
  }

  /** Problem details (RFC 9457); `overrides` replace title, detail or type. */
  toProblemDetails(
    overrides: { readonly title?: string; readonly detail?: string; readonly type?: string } = {},
  ): ProblemDetails {
    const known = ACTION_ERRORS[this.code];
    return {
      type: overrides.type ?? 'about:blank',
      title: overrides.title ?? known.title,
      status: this.status,
      detail: overrides.detail ?? known.detail,
      code: this.code,
      traceId: this.traceId,
      ...(this.diagnosticId === undefined ? {} : { diagnosticId: this.diagnosticId }),
    };
  }

  /** {@link toProblemDetails} as a Web `Response` (`application/problem+json`, `no-store`). */
  toResponse(
    overrides: { readonly title?: string; readonly detail?: string; readonly type?: string } = {},
  ): Response {
    return problemResponse(this.toProblemDetails(overrides));
  }
}

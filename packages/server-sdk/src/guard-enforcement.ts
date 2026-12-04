/**
 * Host-side checks for a mandatory guard enforced through a guard fleet (ADR-0021). Pure
 * functions over verified attestation claims (`attestGuardReadiness`, an allowed decision's
 * `receipt` opened with `openGuardAttestation`): the host calls them inside its own transaction,
 * against the enforcement state it has locked, and refuses with {@link GuardFenceError}.
 *
 * Each check returns `undefined` when the claims prove what is expected, else a short refusal
 * for operators and logs (never shown to end users).
 */

import { randomBytes } from 'node:crypto';

import { GuardUnavailableError } from './errors.ts';
import type { SdkUnavailableDecision } from './errors.ts';
import type { AttestationClaims } from './guard-fleet.ts';

/** What the host's enforcement state requires of any attestation for one tenant and hook. */
export interface AttestationScope {
  readonly appId: string;
  readonly environment: string;
  readonly tenant: string;
  readonly hook: string;
  /** The guard set the host enforces (`guardSetDigest` of the staged or active candidate). */
  readonly guardSet: string;
  /** The lowest generation that may serve it. */
  readonly minGeneration: number;
  /** Now, in Unix ms (the host's clock). */
  readonly nowMs: number;
  /** Oldest acceptable `issuedAt`, as an age in ms. */
  readonly maxAgeMs: number;
  /** Tolerated clock skew for an `issuedAt` in the future, in ms. Default 5000. */
  readonly skewMs?: number;
}

/** {@link checkReadiness} expectations. */
export interface ReadinessScope extends AttestationScope {
  /** The challenge the host sent. */
  readonly challenge: string;
  /** The member's lease must last at least this long from now, in ms. */
  readonly minLeaseMs: number;
}

/** {@link checkReceipt} expectations. */
export interface ReceiptScope extends AttestationScope {
  /** sha256 hex of the envelope the host sent (`receipt.requestSha256`). */
  readonly requestSha256: string;
  readonly traceId: string;
  /** The instance and boot the member attested readiness with: a restart since is refused. */
  readonly instance: string;
  readonly boot: string;
}

const DEFAULT_SKEW_MS = 5000;

function common(
  claims: AttestationClaims,
  kind: string,
  scope: AttestationScope,
): string | undefined {
  if (claims['attestation'] !== 1 || claims['kind'] !== kind) return `not a ${kind} attestation`;
  if (claims['app'] !== scope.appId || claims['environment'] !== scope.environment) {
    return 'attestation is for another app or environment';
  }
  if (claims['tenant'] !== scope.tenant || claims['hook'] !== scope.hook) {
    return 'attestation is for another tenant or hook';
  }
  const generation = claims['generation'];
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation)) {
    return 'attestation has no generation';
  }
  if (generation < scope.minGeneration) {
    return `generation ${generation} is older than the required ${scope.minGeneration}`;
  }
  if (claims['guardSet'] !== scope.guardSet) {
    return `guard set ${String(claims['guardSet'])} is not the required ${scope.guardSet}`;
  }
  const issuedAt = claims['issuedAt'];
  if (typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt)) {
    return 'attestation has no issue time';
  }
  if (issuedAt > scope.nowMs + (scope.skewMs ?? DEFAULT_SKEW_MS)) {
    return 'attestation is issued in the future';
  }
  if (scope.nowMs - issuedAt > scope.maxAgeMs) {
    return `attestation is ${Math.round((scope.nowMs - issuedAt) / 1000)} s old (max ${Math.round(scope.maxAgeMs / 1000)} s)`;
  }
  return undefined;
}

function leaseEndMs(claims: AttestationClaims): number {
  const lease = claims['leaseNotAfter'];
  return typeof lease === 'number' && Number.isSafeInteger(lease) && lease > 0 ? lease * 1000 : 0;
}

/**
 * Whether a readiness attestation proves the member serves exactly the required guard set at a
 * generation no older than required, with enough lease left, without a kill switch deny, for
 * this challenge.
 */
export function checkReadiness(
  claims: AttestationClaims,
  scope: ReadinessScope,
): string | undefined {
  const problem = common(claims, 'readiness', scope);
  if (problem !== undefined) return problem;
  if (claims['challenge'] !== scope.challenge) return 'readiness is for another challenge';
  if (claims['state'] !== 'active') return 'the member serves no active generation';
  if (claims['killSwitchDeny'] !== false) return 'the kill switch denies the hook on this member';
  const lease = leaseEndMs(claims);
  if (lease < scope.nowMs + scope.minLeaseMs) {
    return lease === 0
      ? 'the member has no lease'
      : `the lease ends in ${Math.round((lease - scope.nowMs) / 1000)} s (min ${Math.round(scope.minLeaseMs / 1000)} s)`;
  }
  return undefined;
}

/**
 * Whether an evaluation receipt proves that the member, unrestarted since it attested readiness,
 * allowed exactly this request with the required guard set at an acceptable generation, recently
 * and within its lease.
 */
export function checkReceipt(claims: AttestationClaims, scope: ReceiptScope): string | undefined {
  const problem = common(claims, 'evaluation', scope);
  if (problem !== undefined) return problem;
  if (claims['outcome'] !== 'allowed') return 'the receipt is not an allowed outcome';
  if (claims['request'] !== scope.requestSha256 || claims['traceId'] !== scope.traceId) {
    return 'the receipt is for another request';
  }
  if (claims['instance'] !== scope.instance || claims['boot'] !== scope.boot) {
    return 'the member restarted or is another instance since it attested readiness';
  }
  if (leaseEndMs(claims) <= scope.nowMs) return 'the member lease had ended';
  return undefined;
}

/** A fresh readiness challenge (32 random bytes, hex). */
export function newChallenge(): string {
  return randomBytes(32).toString('hex');
}

/**
 * The host's enforcement state refused a guarded operation (ADR-0021): a rollout in progress or
 * blocked, a suspension, or a receipt that does not prove the current rules ran. A 503 like every
 * {@link GuardUnavailableError}, with the host's own user-facing `detail`.
 */
export class GuardFenceError extends GuardUnavailableError {
  readonly #detail: string;

  constructor(
    hook: string,
    traceId: string,
    detail: string,
    diagnostic: string,
    code = 'guard_unavailable',
  ) {
    const decision: SdkUnavailableDecision = {
      allowed: false,
      source: 'sdk',
      outcome: 'unavailable',
      unavailable: { kind: 'enforcement_fenced' },
      reasons: [],
      generation: null,
      traceId,
      detail: diagnostic,
    };
    super(hook, decision, code);
    this.name = 'GuardFenceError';
    this.#detail = detail;
  }

  override get detail(): string {
    return this.#detail;
  }
}

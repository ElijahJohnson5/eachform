/**
 * Guard fleets (ADR-0021): the named runtime instances a host enforces a mandatory guard through,
 * their readiness attestations (`POST /v1/guard-readiness`) and the evaluation receipts they seal
 * (`x-eachform-guard-attestation`).
 *
 * Every member uses the same runtime key (one key id, one secret), so one attestation key
 * verifies every member's tokens; a member is told apart by the `instance` and `boot` it attests.
 * The secrets stay in SDK-private state: hosts get verified claims, never key material.
 */

import { bodySha256Hex } from '@eachform/protocol/signing';

import { openAttestation } from './attestation.ts';
import { deadlineClock } from './clock.ts';
import { RUNTIME_ENV } from './env.ts';
import { EachformConfigError } from './errors.ts';
import { callRuntime, resolveRuntimeConfig } from './runtime-client.ts';
import type { ResolvedRuntime, RuntimeConfig } from './runtime-client.ts';

/** The environment variable {@link guardFleetFromEnv} reads: `name=url` pairs, comma separated. */
export const GUARD_FLEET_ENV = 'EACHFORM_GUARD_FLEET';

/** Named runtime instances (`^[a-z0-9-]{1,32}$` names), each a full runtime connection. */
export type GuardFleetConfig = Readonly<Record<string, RuntimeConfig>>;

/** Verified claims of an attestation (`kind`, `instance`, `boot`, `generation`, ...). */
export type AttestationClaims = Readonly<Record<string, unknown>>;

/**
 * The receipt of a fleet evaluation: the token the runtime sealed and the digest of the exact
 * request body it answered. Carried by an allowed decision of a call with `member`.
 */
export interface GuardReceipt {
  /** The fleet member that evaluated. */
  readonly member: string;
  /** The runtime's evaluation attestation (`v1.<body>.<mac>`). */
  readonly token: string;
  /** sha256 (lowercase hex) of the envelope bytes that were sent. */
  readonly requestSha256: string;
}

/** `attestGuardReadiness` request: the tenant and hook, and a fresh host challenge (hex). */
export interface ReadinessRequest {
  readonly tenant: string;
  readonly hook: string;
  /** 32 to 128 lowercase hex characters, fresh per request. */
  readonly challenge: string;
}

/** Result of `attestGuardReadiness`. Never throws. */
export type ReadinessResult =
  | { readonly ok: true; readonly token: string; readonly claims: AttestationClaims }
  | {
      readonly ok: false;
      /** Short diagnostic for operators (HTTP status, the runtime's error code). */
      readonly detail: string;
      /** The runtime's own error code (`snapshot_expired`, `state_unknown`, ...) when MACed. */
      readonly runtimeError?: string;
    };

const MEMBER = /^[a-z0-9-]{1,32}$/;
const DEFAULT_READINESS_TIMEOUT_MS = 2000;
const MAX_READINESS_BYTES = 8192;

/**
 * Validates the fleet settings.
 *
 * @throws {EachformConfigError} for an invalid member name or runtime connection
 */
export function resolveGuardFleet(
  config: GuardFleetConfig | undefined,
): ReadonlyMap<string, ResolvedRuntime> {
  const fleet = new Map<string, ResolvedRuntime>();
  for (const [name, runtime] of Object.entries(config ?? {})) {
    if (!MEMBER.test(name)) {
      throw new EachformConfigError(`guardFleet member names must match ${MEMBER.source}`);
    }
    try {
      fleet.set(name, resolveRuntimeConfig(runtime));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'invalid runtime config';
      throw new EachformConfigError(`guardFleet.${name}: ${message}`);
    }
  }
  return fleet;
}

/**
 * The guard fleet from `EACHFORM_GUARD_FLEET` (`a=http://127.0.0.1:7171,b=http://127.0.0.1:7172`)
 * with the key of `EACHFORM_RUNTIME_KEY_ID` and `EACHFORM_RUNTIME_SECRET`, or `undefined` when
 * the variable is unset or empty.
 *
 * @throws {EachformConfigError} for a malformed list or a missing key
 */
export function guardFleetFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): GuardFleetConfig | undefined {
  const list = env[GUARD_FLEET_ENV];
  if (list === undefined || list.trim() === '') return undefined;
  const keyId = env[RUNTIME_ENV.keyId];
  const secret = env[RUNTIME_ENV.secret];
  if (!keyId || !secret) {
    throw new EachformConfigError(
      `${GUARD_FLEET_ENV} needs ${RUNTIME_ENV.keyId} and ${RUNTIME_ENV.secret}`,
    );
  }
  const fleet: Record<string, RuntimeConfig> = {};
  for (const entry of list.split(',')) {
    const at = entry.indexOf('=');
    const name = entry.slice(0, at).trim();
    const url = entry.slice(at + 1).trim();
    if (at < 1 || url === '' || Object.hasOwn(fleet, name)) {
      throw new EachformConfigError(
        `${GUARD_FLEET_ENV} must be a comma-separated list of distinct name=url pairs`,
      );
    }
    fleet[name] = { url, keyId, secret };
  }
  return fleet;
}

/** Verifies an attestation token of `runtime`'s key; `undefined` if it does not verify. */
export function openFleetAttestation(
  runtime: ResolvedRuntime,
  token: string,
): AttestationClaims | undefined {
  return openAttestation(runtime.attestationKey, token);
}

/** Asks one member for its readiness attestation. Never throws. */
export async function requestReadiness(
  runtime: ResolvedRuntime,
  request: ReadinessRequest,
  timeoutMs: number = DEFAULT_READINESS_TIMEOUT_MS,
): Promise<ReadinessResult> {
  const body = new TextEncoder().encode(
    JSON.stringify({ tenant: request.tenant, hook: request.hook, challenge: request.challenge }),
  );
  const result = await callRuntime(runtime, {
    method: 'POST',
    path: '/v1/guard-readiness',
    body,
    signed: true,
    deadline: deadlineClock().now() + timeoutMs,
    maxResponseBytes: MAX_READINESS_BYTES,
  });
  if (!result.ok) {
    return {
      ok: false,
      detail: result.detail,
      ...(result.runtimeError === undefined ? {} : { runtimeError: result.runtimeError }),
    };
  }
  let token: unknown;
  try {
    const answer: unknown = JSON.parse(new TextDecoder().decode(result.body));
    token =
      typeof answer === 'object' && answer !== null && 'attestation' in answer
        ? answer.attestation
        : undefined;
  } catch {
    return { ok: false, detail: 'readiness answer is not JSON' };
  }
  if (typeof token !== 'string') return { ok: false, detail: 'readiness answer has no token' };
  const claims = openFleetAttestation(runtime, token);
  if (claims === undefined) return { ok: false, detail: 'readiness attestation does not verify' };
  if (claims['kind'] !== 'readiness' || claims['challenge'] !== request.challenge) {
    return { ok: false, detail: 'readiness attestation is for another request' };
  }
  return { ok: true, token, claims };
}

/** The receipt for a fleet evaluation answer, when the runtime sent one. */
export function receiptOf(
  member: string,
  attestation: string | undefined,
  body: Uint8Array,
): GuardReceipt | undefined {
  if (attestation === undefined) return undefined;
  return { member, token: attestation, requestSha256: bodySha256Hex(body) };
}

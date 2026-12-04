/**
 * Runtime attestations (ADR-0021), mirrored from `eachform_protocol::attestation`: small JSON
 * statements a runtime instance seals with a key derived from the runtime secret, so the host can
 * keep them and verify them again inside its own transaction.
 *
 * A token is `v1.<base64url(canonical JSON)>.<hex HMAC-SHA256>`, the MAC under
 * `HKDF-SHA256(salt = "eachform/v1", IKM = secret, info = "eachform/v1/attestation", L = 32)`
 * over `eachform-attestation-v1\n` followed by the canonical JSON bytes. Symmetric only
 * (ADR-0010). Shared vectors: `protocol/fixtures/attestation/vectors.json`.
 */

import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

import { canonicalBytes, digestJson } from '@eachform/protocol';

/** Response header carrying an evaluation attestation on `POST /v1/evaluate-guard`. */
export const ATTESTATION_HEADER = 'x-eachform-guard-attestation';
/** Largest token accepted, in bytes. */
export const MAX_ATTESTATION_BYTES = 4096;

const KEY_SALT = 'eachform/v1';
const KEY_INFO = 'eachform/v1/attestation';
const MAC_PREFIX = 'eachform-attestation-v1\n';
const TOKEN = /^v1\.([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/;

/** Derives the attestation key of a runtime secret. Treat the result as secret. */
export function deriveAttestationKey(secret: Uint8Array): Uint8Array {
  if (secret.length < 32) throw new TypeError('runtime secret must be at least 32 bytes');
  return new Uint8Array(hkdfSync('sha256', secret, KEY_SALT, KEY_INFO, 32));
}

function tag(key: Uint8Array, canonical: Uint8Array): Buffer {
  return createHmac('sha256', key).update(MAC_PREFIX).update(canonical).digest();
}

/** Seals a JSON object into a token (the runtime's side; used by the fake runtime and tests). */
export function sealAttestation(key: Uint8Array, value: Readonly<Record<string, unknown>>): string {
  const canonical = canonicalBytes(value);
  return `v1.${Buffer.from(canonical).toString('base64url')}.${tag(key, canonical).toString('hex')}`;
}

/**
 * Verifies `token` under `key` and returns its JSON object, or `undefined` if it is malformed,
 * too large, not canonical JSON or its MAC does not verify (constant time).
 */
export function openAttestation(
  key: Uint8Array,
  token: string,
): Readonly<Record<string, unknown>> | undefined {
  if (token.length > MAX_ATTESTATION_BYTES) return undefined;
  const match = TOKEN.exec(token);
  if (match === null) return undefined;
  const [, body = '', mac = ''] = match;
  const canonical = Buffer.from(body, 'base64url');
  // Only canonical unpadded base64url is accepted (as in Rust).
  if (canonical.toString('base64url') !== body) return undefined;
  const expected = tag(key, canonical);
  const actual = Buffer.from(mac, 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(canonical.toString('utf8'));
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (!Buffer.from(canonicalBytes(value)).equals(canonical)) return undefined;
  return value;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One guard of a guard set: a feature and the exact artifact whose guard runs. */
export interface GuardSetMember {
  readonly feature: string;
  /** `sha256:<hex>`: the artifact descriptor digest (managed mode). */
  readonly artifact: string;
}

/**
 * The identity of a guard set: `sha256:` over the canonical JSON array of its members, sorted by
 * feature and artifact and without duplicates (`[]` for no guards). The runtime computes the same
 * digest for the guards it enforces for a tenant and hook.
 */
export function guardSetDigest(members: readonly GuardSetMember[]): string {
  const sorted = members
    .map(({ feature, artifact }) => ({ feature, artifact }))
    .toSorted((a, b) =>
      a.feature === b.feature ? compare(a.artifact, b.artifact) : compare(a.feature, b.feature),
    )
    .filter(
      (member, i, all) =>
        i === 0 ||
        member.feature !== all[i - 1]?.feature ||
        member.artifact !== all[i - 1]?.artifact,
    );
  return digestJson(sorted);
}

function compare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

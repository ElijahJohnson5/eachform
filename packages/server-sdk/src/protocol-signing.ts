// VENDORED COPY of packages/protocol/src/signing.ts from wp/p1p-protocol (commit 6d4844d), the
// reference implementation behind `@adaptive/protocol/signing`. Do not edit. When that entry
// point is on main, delete this file and import from '@adaptive/protocol/signing' in signing.ts
// and testing.ts (the only importers).

/**
 * Signed requests on the runtime private API (host SDK → runtime), reference implementation.
 *
 * Node only (`node:crypto`), so it lives behind its own entry point,
 * `@adaptive/protocol/signing`, and nothing in the main entry point imports it: browser and
 * guest bundles never pull it in. The scheme is specified in `protocol/README.md` ("Runtime
 * private API") and mirrored in `adaptive_protocol::signing`; both assert
 * `protocol/fixtures/signing/vectors.json`.
 *
 * A request is signed with HMAC-SHA256 over `METHOD\nPATH\nTIMESTAMP\nNONCE\nBODY_SHA256_HEX\n`.
 * Every field is checked against a strict pattern before it is joined, so no field can smuggle a
 * newline into another field's position.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** Header names, lower-case as they appear in HTTP/2 and in Node's `IncomingMessage`. */
export const SIGNED_REQUEST_HEADERS = {
  keyId: 'x-adaptive-key-id',
  timestamp: 'x-adaptive-timestamp',
  nonce: 'x-adaptive-nonce',
  signature: 'x-adaptive-signature',
} as const;
/** Prefix of the signature header value (scheme version 1). */
export const SIGNATURE_PREFIX = 'v1=';
/** Largest accepted distance between the request timestamp and the receiver's clock. */
export const MAX_CLOCK_SKEW_MS = 30_000;
/** Smallest accepted secret, in bytes. */
export const MIN_SECRET_BYTES = 32;
/** Environment variable holding the runtime's keys (`id:hexsecret[,id:hexsecret]`). */
export const RUNTIME_KEYS_ENV = 'ADAPTIVE_RUNTIME_KEYS';

/** Signing input that failed its pattern. Identical to the Rust `SigningError::field` names. */
export type SigningField =
  | 'method'
  | 'path'
  | 'timestamp'
  | 'nonce'
  | 'bodySha256'
  | 'keyId'
  | 'secret'
  | 'runtimeKeys';

/** A signing input does not match its pattern. The message never includes secrets. */
export class SigningError extends Error {
  readonly field: SigningField;

  constructor(field: SigningField) {
    super(`invalid signing input: ${field}`);
    this.name = 'SigningError';
    this.field = field;
  }
}

const METHOD = /^[A-Z]{1,16}$/;
// RFC 3986 pchar plus '/', with well-formed percent-encodings; starts with '/'.
const PATH = /^\/(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})*$/;
const MAX_PATH_LENGTH = 2048;
const TIMESTAMP = /^(?:0|[1-9][0-9]{0,15})$/;
const NONCE = /^[0-9a-f]{32}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SIGNATURE = /^v1=[0-9a-f]{64}$/;
const KEY_ID = /^[a-z0-9-]{1,32}$/;
const SECRET_HEX = /^(?:[0-9a-f]{2})+$/;

/** Whether `keyId` is a valid key identifier (`^[a-z0-9-]{1,32}$`). */
export function isKeyId(keyId: string): boolean {
  return KEY_ID.test(keyId);
}

/** Lower-case hex sha256 of the raw body bytes (of nothing, for a request without a body). */
export function bodySha256Hex(body: Uint8Array | string): string {
  return createHash('sha256').update(body).digest('hex');
}

/**
 * Parses a timestamp header: a canonical decimal integer (no sign, no leading zeros) up to
 * 2^53 - 1 milliseconds.
 *
 * @throws {SigningError} field `timestamp`
 */
export function parseTimestamp(timestamp: string): number {
  const value = TIMESTAMP.test(timestamp) ? Number(timestamp) : Number.NaN;
  if (!Number.isSafeInteger(value)) throw new SigningError('timestamp');
  return value;
}

/** Whether a request timestamp is within {@link MAX_CLOCK_SKEW_MS} of `nowMs` (inclusive). */
export function isTimestampFresh(timestampMs: number, nowMs: number): boolean {
  return Math.abs(timestampMs - nowMs) <= MAX_CLOCK_SKEW_MS;
}

/**
 * The canonical string to sign: the five fields, each followed by `\n`. A numeric `timestamp`
 * must be a safe non-negative integer and is written in decimal.
 *
 * @throws {SigningError} for the first field that does not match its pattern
 */
export function signingString(
  method: string,
  path: string,
  timestamp: number | string,
  nonce: string,
  bodySha256: string,
): string {
  if (!METHOD.test(method)) throw new SigningError('method');
  if (path.length > MAX_PATH_LENGTH || !PATH.test(path)) throw new SigningError('path');
  const time = typeof timestamp === 'number' ? String(timestamp) : timestamp;
  if (typeof timestamp === 'number' && !(Number.isSafeInteger(timestamp) && timestamp >= 0)) {
    throw new SigningError('timestamp');
  }
  parseTimestamp(time);
  if (!NONCE.test(nonce)) throw new SigningError('nonce');
  if (!SHA256_HEX.test(bodySha256)) throw new SigningError('bodySha256');
  return `${method}\n${path}\n${time}\n${nonce}\n${bodySha256}\n`;
}

function hmac(secret: Uint8Array, input: string): Buffer {
  if (secret.length < MIN_SECRET_BYTES) throw new SigningError('secret');
  return createHmac('sha256', secret).update(input, 'utf8').digest();
}

/**
 * The signature header value for `input` (a {@link signingString}): `v1=` + lower-case hex
 * HMAC-SHA256.
 *
 * @throws {SigningError} field `secret` if the secret is shorter than {@link MIN_SECRET_BYTES}
 */
export function sign(secret: Uint8Array, input: string): string {
  return SIGNATURE_PREFIX + hmac(secret, input).toString('hex');
}

/**
 * Whether `signature` is the valid header value for `input`. The tag comparison is constant
 * time. A malformed header (wrong prefix, upper-case or wrong-length hex) or a short secret is
 * simply not valid.
 */
export function verify(secret: Uint8Array, input: string, signature: string): boolean {
  if (!SIGNATURE.test(signature) || secret.length < MIN_SECRET_BYTES) return false;
  const expected = hmac(secret, input);
  const actual = Buffer.from(signature.slice(SIGNATURE_PREFIX.length), 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Parses `ADAPTIVE_RUNTIME_KEYS`: `id:hexsecret[,id:hexsecret]` with no whitespace, key IDs
 * matching {@link isKeyId} and unique, secrets as lower-case hex of at least
 * {@link MIN_SECRET_BYTES} bytes.
 *
 * @throws {SigningError} field `runtimeKeys`; the error never includes the value
 */
export function parseRuntimeKeys(value: string): Map<string, Uint8Array> {
  const keys = new Map<string, Uint8Array>();
  for (const entry of value.split(',')) {
    const colon = entry.indexOf(':');
    const id = colon === -1 ? '' : entry.slice(0, colon);
    const secret = colon === -1 ? '' : entry.slice(colon + 1);
    if (
      !isKeyId(id) ||
      !SECRET_HEX.test(secret) ||
      secret.length < 2 * MIN_SECRET_BYTES ||
      keys.has(id)
    ) {
      throw new SigningError('runtimeKeys');
    }
    keys.set(id, Uint8Array.from(Buffer.from(secret, 'hex')));
  }
  return keys;
}

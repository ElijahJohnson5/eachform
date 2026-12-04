/**
 * Signed requests on the runtime private API (host SDK → runtime), reference implementation.
 *
 * Node only (`node:crypto`), so it lives behind its own entry point,
 * `@eachform/protocol/signing`, and nothing in the main entry point imports it: browser and
 * guest bundles never pull it in. The scheme is specified in `protocol/README.md` ("Runtime
 * private API") and mirrored in `eachform_protocol::signing`; both assert
 * `protocol/fixtures/signing/vectors.json`.
 *
 * A request is signed with HMAC-SHA256 over `METHOD\nPATH\nTIMESTAMP\nNONCE\nBODY_SHA256_HEX\n`.
 * Every field is checked against a strict pattern before it is joined, so no field can smuggle a
 * newline into another field's position.
 *
 * The runtime authenticates its answer to a verified request with HMAC-SHA256 under a response
 * key derived from the same secret ({@link deriveResponseKey}, HKDF-SHA256) over
 * `adaptive-response-v1\nKEY_ID\nSTATUS\nMETHOD\nPATH\nTIMESTAMP\nNONCE\nBODY_SHA256_HEX\nRESPONSE_BODY_SHA256_HEX\n`,
 * sent as `x-adaptive-response-signature` ({@link responseSigningString}, {@link signResponse},
 * {@link verifyResponse}).
 */

import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

// Protocol identity, not a missed rename: the `adaptive` header names, signing prefixes and HKDF
// labels in this file are wire identity and change only with a protocol version bump.
/** Header names, lower-case as they appear in HTTP/2 and in Node's `IncomingMessage`. */
export const SIGNED_REQUEST_HEADERS = {
  keyId: 'x-adaptive-key-id',
  timestamp: 'x-adaptive-timestamp',
  nonce: 'x-adaptive-nonce',
  signature: 'x-adaptive-signature',
} as const;
/**
 * Headers of an authenticated response: the key id the request was verified with, and `v1=` +
 * the lower-case hex HMAC-SHA256 of the response string to sign under the response key.
 */
export const SIGNED_RESPONSE_HEADERS = {
  keyId: 'x-adaptive-key-id',
  signature: 'x-adaptive-response-signature',
} as const;
/** Prefix of the signature header value (scheme version 1). */
export const SIGNATURE_PREFIX = 'v1=';
/** First line of the response string to sign (scheme version 1). */
export const RESPONSE_SIGNING_PREFIX = 'adaptive-response-v1';
/** HKDF-SHA256 salt of the response key (fixed, public, ASCII). */
export const RESPONSE_KEY_SALT = 'adaptive/v1';
/** HKDF-SHA256 info of the response key (ASCII). */
export const RESPONSE_KEY_INFO = 'adaptive/v1/response';
/** Largest accepted distance between the request timestamp and the receiver's clock. */
export const MAX_CLOCK_SKEW_MS = 30_000;
/** Smallest accepted secret, in bytes. */
export const MIN_SECRET_BYTES = 32;
/** Environment variable holding the runtime's keys (`id:hexsecret[,id:hexsecret]`). */
export const RUNTIME_KEYS_ENV = 'EACHFORM_RUNTIME_KEYS';

/** Signing input that failed its pattern. Identical to the Rust `SigningError::field` names. */
export type SigningField =
  | 'method'
  | 'path'
  | 'timestamp'
  | 'nonce'
  | 'bodySha256'
  | 'status'
  | 'responseBodySha256'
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
 * The key that MACs runtime responses: `HKDF-SHA256(salt = "adaptive/v1", IKM = secret,
 * info = "adaptive/v1/response", L = 32)` (RFC 5869). A response is never MACed with the raw
 * secret, which signs requests in v1. Treat the result as secret.
 *
 * @throws {SigningError} field `secret` if the secret is shorter than {@link MIN_SECRET_BYTES}
 */
export function deriveResponseKey(secret: Uint8Array): Uint8Array {
  if (secret.length < MIN_SECRET_BYTES) throw new SigningError('secret');
  return new Uint8Array(hkdfSync('sha256', secret, RESPONSE_KEY_SALT, RESPONSE_KEY_INFO, 32));
}

/**
 * The fields of a response string to sign: the response's status and body hash, bound to the
 * verified request it answers (key id, method, path, timestamp, nonce and body hash).
 */
export interface ResponseSigningInput {
  /** The key id the request was verified with (echoed in `x-adaptive-key-id`). */
  readonly keyId: string;
  /** The response status, an integer in `100..=599`, written in decimal (three digits). */
  readonly status: number;
  readonly method: string;
  /** The request path exactly as signed. */
  readonly path: string;
  /** The request's `x-adaptive-timestamp` (a number is written in decimal). */
  readonly timestamp: number | string;
  readonly nonce: string;
  /** Lower-case hex SHA-256 of the request body bytes. */
  readonly requestBodySha256: string;
  /** Lower-case hex SHA-256 of the response body bytes exactly as received. */
  readonly responseBodySha256: string;
}

/**
 * The canonical response string to sign: `adaptive-response-v1` and the eight fields, each line
 * followed by `\n`.
 *
 * @throws {SigningError} for the first field, in string order, that does not match its pattern
 */
export function responseSigningString(input: ResponseSigningInput): string {
  if (!isKeyId(input.keyId)) throw new SigningError('keyId');
  if (!(Number.isInteger(input.status) && input.status >= 100 && input.status <= 599)) {
    throw new SigningError('status');
  }
  const request = signingString(
    input.method,
    input.path,
    input.timestamp,
    input.nonce,
    input.requestBodySha256,
  );
  if (!SHA256_HEX.test(input.responseBodySha256)) throw new SigningError('responseBodySha256');
  return `${RESPONSE_SIGNING_PREFIX}\n${input.keyId}\n${input.status}\n${request}${input.responseBodySha256}\n`;
}

/**
 * The `x-adaptive-response-signature` value for a response string to sign: `v1=` + lower-case
 * hex HMAC-SHA256 under `responseKey` (from {@link deriveResponseKey}).
 *
 * @throws {SigningError} field `secret` if the key is shorter than 32 bytes
 */
export function signResponse(responseKey: Uint8Array, input: string): string {
  return sign(responseKey, input);
}

/**
 * Whether `signature` (the header value; `null` or `undefined` when the header is missing) is
 * valid for the response string to sign. The tag comparison is constant time. A missing or
 * malformed header (wrong prefix, upper-case or wrong-length hex) is simply not valid.
 */
export function verifyResponse(
  responseKey: Uint8Array,
  input: string,
  signature: string | null | undefined,
): boolean {
  return typeof signature === 'string' && verify(responseKey, input, signature);
}

/**
 * Parses `EACHFORM_RUNTIME_KEYS`: `id:hexsecret[,id:hexsecret]` with no whitespace, key IDs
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

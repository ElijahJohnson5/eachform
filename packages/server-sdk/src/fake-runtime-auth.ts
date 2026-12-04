// Request signature checks and response MACs of the fake runtime.

import { randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

import {
  SIGNED_REQUEST_HEADERS,
  SIGNED_RESPONSE_HEADERS,
  bodySha256Hex,
  deriveResponseKey,
  isTimestampFresh,
  parseTimestamp,
  responseSigningString,
  signResponse,
  signingString,
  verify,
} from '@eachform/protocol/signing';

/** A request as the fake received it. */
export interface RecordedRequest {
  readonly method: string;
  /** The request target exactly as sent (path and any query string). */
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}
export function bodyBytes(body: unknown): Buffer {
  return body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8');
}

export function decodeSecret(secret: string | Uint8Array | undefined): Uint8Array {
  if (secret === undefined) return Uint8Array.from(randomBytes(32));
  if (typeof secret !== 'string') return Uint8Array.from(secret);
  if (!/^(?:[0-9a-f]{2}){32,}$/.test(secret)) {
    throw new TypeError('fake runtime secret must be lowercase hex of at least 32 bytes');
  }
  return Uint8Array.from(Buffer.from(secret, 'hex'));
}

/** The single value of a header, or `undefined` if it is missing or repeated. */
export function single(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Verifies a request's authentication the way the runtime does (steps 1–4 of "Runtime private
 * API"; the nonce check is the caller's): the four headers once each, a known key id, a fresh
 * canonical timestamp, and a constant-time signature check over the path exactly as received (a
 * query string is rejected). Returns the verified key id, or `undefined`.
 */
export function verifySignature(
  request: RecordedRequest,
  keys: Readonly<Record<string, Uint8Array>>,
  now: number = Date.now(),
): string | undefined {
  const keyId = single(request.headers, SIGNED_REQUEST_HEADERS.keyId);
  const timestamp = single(request.headers, SIGNED_REQUEST_HEADERS.timestamp);
  const nonce = single(request.headers, SIGNED_REQUEST_HEADERS.nonce);
  const signature = single(request.headers, SIGNED_REQUEST_HEADERS.signature);
  if (!keyId || !timestamp || !nonce || !signature) return undefined;
  if (!Object.hasOwn(keys, keyId)) return undefined;
  const secret = keys[keyId];
  if (!secret) return undefined;
  try {
    if (!isTimestampFresh(parseTimestamp(timestamp), now)) return undefined;
    const input = signingString(
      request.method,
      request.path,
      timestamp,
      nonce,
      bodySha256Hex(request.body),
    );
    return verify(secret, input, signature) ? keyId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The response MAC headers the runtime sends with `status` and `body` in answer to `request`,
 * which must have verified under `keyId` / `secret` (`protocol/README.md`, "Signed responses").
 */
export function responseMacHeaders(
  request: RecordedRequest,
  keyId: string,
  secret: Uint8Array,
  status: number,
  body: Uint8Array,
): Record<string, string> {
  const header = (name: string): string => single(request.headers, name) ?? '';
  const input = responseSigningString({
    keyId,
    status,
    method: request.method,
    path: request.path,
    timestamp: header(SIGNED_REQUEST_HEADERS.timestamp),
    nonce: header(SIGNED_REQUEST_HEADERS.nonce),
    requestBodySha256: bodySha256Hex(request.body),
    responseBodySha256: bodySha256Hex(body),
  });
  return {
    [SIGNED_RESPONSE_HEADERS.keyId]: keyId,
    [SIGNED_RESPONSE_HEADERS.signature]: signResponse(deriveResponseKey(secret), input),
  };
}

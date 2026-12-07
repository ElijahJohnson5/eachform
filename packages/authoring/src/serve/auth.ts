/**
 * Request authentication of the authoring engine process, exactly the runtime's private-API
 * scheme (`protocol/README.md`, "Runtime private API"; `@eachform/protocol/signing`): the host
 * relay signs every request with HMAC-SHA256 under a shared key, the process checks the four
 * headers, the key id, the timestamp (±30 s) and the signature over the path as received, and
 * refuses a nonce it has seen; every answer to a verified request carries the response MAC under
 * the HKDF-derived response key, so the relay trusts nothing the process did not send.
 */

import type { IncomingHttpHeaders } from 'node:http';

import {
  MAX_CLOCK_SKEW_MS,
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

/** Nonces remembered at once; past it the oldest go first (they are past the skew window). */
const MAX_NONCES = 100_000;

/** A request as received: method, the path exactly as sent, headers and raw body. */
export interface ReceivedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Uint8Array;
}

/** What a verified request was bound to, for its response MAC. */
export interface Verified {
  readonly keyId: string;
  readonly responseKey: Uint8Array;
  readonly timestamp: string;
  readonly nonce: string;
  readonly bodySha256: string;
}

function single(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

export interface RequestVerifier {
  /** The verified request, or `undefined` (unknown key, stale, replayed or bad signature). */
  readonly verify: (request: ReceivedRequest) => Verified | undefined;
}

export function createVerifier(
  keys: ReadonlyMap<string, Uint8Array>,
  now: () => number = Date.now,
): RequestVerifier {
  const responseKeys = new Map([...keys].map(([id, secret]) => [id, deriveResponseKey(secret)]));
  const seen = new Map<string, number>();

  function fresh(nonce: string, at: number): boolean {
    for (const [old, expires] of seen) {
      if (expires > at && seen.size < MAX_NONCES) break;
      seen.delete(old);
    }
    if (seen.has(nonce)) return false;
    seen.set(nonce, at + 2 * MAX_CLOCK_SKEW_MS);
    return true;
  }

  return {
    verify(request) {
      const keyId = single(request.headers, SIGNED_REQUEST_HEADERS.keyId);
      const timestamp = single(request.headers, SIGNED_REQUEST_HEADERS.timestamp);
      const nonce = single(request.headers, SIGNED_REQUEST_HEADERS.nonce);
      const signature = single(request.headers, SIGNED_REQUEST_HEADERS.signature);
      if (!keyId || !timestamp || !nonce || !signature) return undefined;
      const secret = keys.get(keyId);
      const responseKey = responseKeys.get(keyId);
      if (!secret || !responseKey) return undefined;
      try {
        const at = now();
        if (!isTimestampFresh(parseTimestamp(timestamp), at)) return undefined;
        const bodySha256 = bodySha256Hex(request.body);
        const input = signingString(request.method, request.path, timestamp, nonce, bodySha256);
        if (!verify(secret, input, signature) || !fresh(nonce, at)) return undefined;
        return { keyId, responseKey, timestamp, nonce, bodySha256 };
      } catch {
        return undefined;
      }
    },
  };
}

/** The response MAC headers for `status` and `body` answering a verified request. */
export function macHeaders(
  request: ReceivedRequest,
  verified: Verified,
  status: number,
  body: Uint8Array,
): Record<string, string> {
  const input = responseSigningString({
    keyId: verified.keyId,
    status,
    method: request.method,
    path: request.path,
    timestamp: verified.timestamp,
    nonce: verified.nonce,
    requestBodySha256: verified.bodySha256,
    responseBodySha256: bodySha256Hex(body),
  });
  return {
    [SIGNED_RESPONSE_HEADERS.keyId]: verified.keyId,
    [SIGNED_RESPONSE_HEADERS.signature]: signResponse(verified.responseKey, input),
  };
}

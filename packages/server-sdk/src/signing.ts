/**
 * Request signing for the runtime private API, on top of the protocol reference implementation
 * (`@eachform/protocol/signing`), which owns the scheme, the field patterns and the shared vectors.
 *
 * String to sign: `METHOD\nPATH\nTIMESTAMP\nNONCE\nBODY_SHA256_HEX\n`, PATH exactly as sent (no
 * query string, no decoding), TIMESTAMP canonical decimal milliseconds, BODY_SHA256_HEX over the
 * raw body bytes. Header `x-eachform-signature: v1=<lowercase hex HMAC-SHA256>`.
 */

import { randomBytes } from 'node:crypto';

import {
  MIN_SECRET_BYTES,
  SIGNED_REQUEST_HEADERS,
  bodySha256Hex,
  isKeyId,
  sign,
  signingString,
} from '@eachform/protocol/signing';

export { MIN_SECRET_BYTES, SIGNED_REQUEST_HEADERS, isKeyId };

/** A fresh nonce: 128 random bits as 32 lowercase hex characters. */
export function generateNonce(): string {
  return randomBytes(16).toString('hex');
}

const SECRET_HEX = /^(?:[0-9a-f]{2})+$/;

/**
 * Decodes a runtime secret. A string must be lowercase hex, the same format as a secret in
 * `EACHFORM_RUNTIME_KEYS=id:hexsecret`; bytes are used as they are. Either way it must be at
 * least {@link MIN_SECRET_BYTES} bytes.
 *
 * @throws {TypeError} whose message never contains the secret
 */
export function decodeSecret(secret: string | Uint8Array): Uint8Array {
  let bytes: Uint8Array;
  if (typeof secret === 'string') {
    if (!SECRET_HEX.test(secret)) throw new TypeError('runtime.secret must be lowercase hex');
    bytes = Uint8Array.from(Buffer.from(secret, 'hex'));
  } else {
    bytes = Uint8Array.from(secret);
  }
  if (bytes.length < MIN_SECRET_BYTES) {
    throw new TypeError(`runtime.secret must be at least ${MIN_SECRET_BYTES} bytes`);
  }
  return bytes;
}

/**
 * The four authentication headers for one request.
 *
 * @throws {SigningError} if a field does not match its pattern (e.g. a path with a query string)
 */
export function signedHeaders(
  keyId: string,
  secret: Uint8Array,
  method: string,
  path: string,
  body: Uint8Array,
  now: number = Date.now(),
  nonce: string = generateNonce(),
): Record<string, string> {
  const timestamp = Math.floor(now);
  const signature = sign(
    secret,
    signingString(method, path, timestamp, nonce, bodySha256Hex(body)),
  );
  return {
    [SIGNED_REQUEST_HEADERS.keyId]: keyId,
    [SIGNED_REQUEST_HEADERS.timestamp]: String(timestamp),
    [SIGNED_REQUEST_HEADERS.nonce]: nonce,
    [SIGNED_REQUEST_HEADERS.signature]: signature,
  };
}

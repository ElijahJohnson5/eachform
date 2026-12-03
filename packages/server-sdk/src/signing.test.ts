// Shared signed-request vectors. `fixtures/signing-vectors.json` is a copy of
// protocol/fixtures/signing/vectors.json from wp/p1p-protocol; once that is on main, read the
// shared file instead and delete the copy.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { SigningError, signingString } from './protocol-signing.ts';
import { SIGNED_REQUEST_HEADERS, decodeSecret, generateNonce, signedHeaders } from './signing.ts';
import { verifySignature } from './testing.ts';
import type { RecordedRequest } from './testing.ts';

interface SignVector {
  name: string;
  keyId: string;
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  bodyHex: string;
  bodySha256: string;
  signingString: string;
  signature: string;
}

interface Vectors {
  secrets: Record<string, string>;
  sign: SignVector[];
  verify: { name: string; base: string; change: Partial<SignVector>; valid: boolean }[];
  invalidInputs: {
    name: string;
    method: string;
    path: string;
    timestamp: string;
    nonce: string;
    bodySha256: string;
    error: string | null;
  }[];
}

const vectors: Vectors = JSON.parse(
  readFileSync(new URL('fixtures/signing-vectors.json', import.meta.url), 'utf8'),
);

const fromHex = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, 'hex'));

function secret(keyId: string): Uint8Array {
  const hex = vectors.secrets[keyId];
  if (hex === undefined) throw new Error(`unknown key ${keyId}`);
  return fromHex(hex);
}

function baseVector(name: string): SignVector {
  const vector = vectors.sign.find((candidate) => candidate.name === name);
  if (!vector) throw new Error(`unknown base vector ${name}`);
  return vector;
}

/** A request as the runtime would receive it from {@link signedHeaders}. */
function recorded(vector: SignVector): RecordedRequest {
  const headers = signedHeaders(
    vector.keyId,
    secret(vector.keyId),
    vector.method,
    vector.path,
    fromHex(vector.bodyHex),
    Number(vector.timestamp),
    vector.nonce,
  );
  return {
    method: vector.method,
    path: vector.path,
    headers,
    body: Buffer.from(vector.bodyHex, 'hex'),
  };
}

describe('signedHeaders against the shared vectors', () => {
  it.each(vectors.sign.map((vector) => [vector.name, vector] as const))('%s', (_name, vector) => {
    const { headers } = recorded(vector);
    expect(headers).toEqual({
      'x-adaptive-key-id': vector.keyId,
      'x-adaptive-timestamp': vector.timestamp,
      'x-adaptive-nonce': vector.nonce,
      'x-adaptive-signature': vector.signature,
    });
  });

  it('uses the protocol header names', () => {
    expect(SIGNED_REQUEST_HEADERS).toEqual({
      keyId: 'x-adaptive-key-id',
      timestamp: 'x-adaptive-timestamp',
      nonce: 'x-adaptive-nonce',
      signature: 'x-adaptive-signature',
    });
  });

  it('refuses to sign a path with a query string', () => {
    const vector = baseVector('evaluate-guard');
    expect(() =>
      signedHeaders(
        'k1',
        secret('k1'),
        'POST',
        '/v1/evaluate-guard?x=1',
        new Uint8Array(0),
        0,
        vector.nonce,
      ),
    ).toThrow(SigningError);
  });

  it('uses a fresh 128-bit nonce per request', () => {
    const nonces = new Set(Array.from({ length: 100 }, () => generateNonce()));
    expect(nonces.size).toBe(100);
    expect([...nonces].every((nonce) => /^[0-9a-f]{32}$/.test(nonce))).toBe(true);
  });
});

describe('runtime-side verification (fake runtime) against the shared vectors', () => {
  const keys = Object.fromEntries(Object.keys(vectors.secrets).map((id) => [id, secret(id)]));
  it.each(vectors.verify.map((vector) => [vector.name, vector] as const))('%s', (_name, vector) => {
    const base = baseVector(vector.base);
    const signed = recorded(base);
    const changed = { ...base, ...vector.change };
    const tampered: RecordedRequest = {
      method: changed.method,
      path: changed.path,
      headers: {
        'x-adaptive-key-id': changed.keyId,
        'x-adaptive-timestamp': changed.timestamp,
        'x-adaptive-nonce': changed.nonce,
        'x-adaptive-signature': vector.change.signature ?? signed.headers['x-adaptive-signature'],
      },
      body: Buffer.from(changed.bodyHex, 'hex'),
    };
    expect(verifySignature(tampered, keys, Number(base.timestamp))).toBe(vector.valid);
  });
});

describe('signingString input validation against the shared vectors', () => {
  it.each(vectors.invalidInputs.map((vector) => [vector.name, vector] as const))(
    '%s',
    (_name, vector) => {
      let field: string | null = null;
      try {
        signingString(
          vector.method,
          vector.path,
          vector.timestamp,
          vector.nonce,
          vector.bodySha256,
        );
      } catch (error) {
        field = error instanceof SigningError ? error.field : 'unexpected';
      }
      expect(field).toBe(vector.error);
    },
  );
});

function messageOf(value: string | Uint8Array): string {
  try {
    decodeSecret(value);
  } catch (error) {
    return error instanceof Error ? error.message : 'non-error';
  }
  return '';
}

const HEX_SECRET = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';

describe('decodeSecret', () => {
  it('decodes lowercase hex secrets and accepts raw bytes of at least 32 bytes', () => {
    expect(decodeSecret(HEX_SECRET)).toEqual(fromHex(HEX_SECRET));
    expect(decodeSecret(fromHex(HEX_SECRET))).toEqual(fromHex(HEX_SECRET));
  });

  it.each([
    'ab'.repeat(31),
    HEX_SECRET.toUpperCase(),
    `zz${HEX_SECRET.slice(2)}`,
    `${HEX_SECRET}0`,
  ])('rejects string secret %# without echoing it', (value) => {
    const message = messageOf(value);
    expect(message).toMatch(/^runtime\.secret/);
    expect(message).not.toContain(value);
  });

  it('rejects secrets shorter than 32 bytes', () => {
    expect(messageOf(new Uint8Array(31))).toMatch(/at least 32 bytes/);
  });
});

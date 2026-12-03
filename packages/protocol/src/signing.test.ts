// Signed-request vectors: the same /protocol/fixtures/signing/vectors.json is asserted here and
// in crates/protocol/tests/signing.rs.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  RESPONSE_KEY_INFO,
  RESPONSE_KEY_SALT,
  SigningError,
  bodySha256Hex,
  deriveResponseKey,
  isTimestampFresh,
  parseRuntimeKeys,
  parseTimestamp,
  responseSigningString,
  sign,
  signResponse,
  signingString,
  verify,
  verifyResponse,
} from './signing.ts';

interface Request {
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
  sign: Request[];
  verify: { name: string; base: string; change: Partial<Request>; valid: boolean }[];
  invalidInputs: {
    name: string;
    method: string;
    path: string;
    timestamp: string;
    nonce: string;
    bodySha256: string;
    error: string | null;
  }[];
  timestamps: { timestamp: string; now: number; fresh: boolean }[];
  runtimeKeys: { name: string; value: string; keys: Record<string, string> | null }[];
}

const vectors: Vectors = JSON.parse(
  readFileSync(new URL('../../../protocol/fixtures/signing/vectors.json', import.meta.url), 'utf8'),
);

const fromHex = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, 'hex'));

function secret(keyId: string): Uint8Array {
  const hex = vectors.secrets[keyId];
  if (hex === undefined) throw new Error(`unknown key ${keyId}`);
  return fromHex(hex);
}

/** Signing string the receiver rebuilds from what it received, or undefined if a field is invalid. */
function rebuild(request: Request): string | undefined {
  try {
    const { method, path, timestamp, nonce, bodyHex } = request;
    return signingString(method, path, timestamp, nonce, bodySha256Hex(fromHex(bodyHex)));
  } catch (error) {
    if (error instanceof SigningError) return undefined;
    throw error;
  }
}

describe('sign vectors', () => {
  it.each(vectors.sign.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(bodySha256Hex(fromHex(c.bodyHex))).toBe(c.bodySha256);
    const input = signingString(c.method, c.path, c.timestamp, c.nonce, c.bodySha256);
    expect(input).toBe(c.signingString);
    expect(sign(secret(c.keyId), input)).toBe(c.signature);
    expect(verify(secret(c.keyId), input, c.signature)).toBe(true);
  });

  it('accepts a numeric timestamp', () => {
    const [c] = vectors.sign;
    if (!c) throw new Error('no sign vectors');
    const input = signingString(c.method, c.path, Number(c.timestamp), c.nonce, c.bodySha256);
    expect(input).toBe(c.signingString);
    expect(() => signingString(c.method, c.path, -1, c.nonce, c.bodySha256)).toThrow(SigningError);
    expect(() => signingString(c.method, c.path, 1.5, c.nonce, c.bodySha256)).toThrow(SigningError);
  });

  it('hashes a string body as UTF-8', () => {
    expect(bodySha256Hex('é')).toBe(bodySha256Hex(Uint8Array.of(0xc3, 0xa9)));
  });
});

describe('tampered requests', () => {
  it.each(vectors.verify.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const base = vectors.sign.find((s) => s.name === c.base);
    if (!base) throw new Error(`unknown base ${c.base}`);
    const request: Request = { ...base, ...c.change };
    const input = rebuild(request);
    const valid = input !== undefined && verify(secret(request.keyId), input, request.signature);
    expect(valid).toBe(c.valid);
  });
});

describe('invalid signing inputs', () => {
  it.each(vectors.invalidInputs.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    let field: string | null = null;
    try {
      signingString(c.method, c.path, c.timestamp, c.nonce, c.bodySha256);
    } catch (error) {
      if (!(error instanceof SigningError)) throw error;
      field = error.field;
    }
    expect(field).toBe(c.error);
  });
});

describe('timestamp freshness', () => {
  it.each(vectors.timestamps)('$timestamp at $now', ({ timestamp, now, fresh }) => {
    expect(isTimestampFresh(parseTimestamp(timestamp), now)).toBe(fresh);
  });
});

describe('runtime keys', () => {
  it.each(vectors.runtimeKeys.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    let parsed: Record<string, string> | null;
    let message: string | undefined;
    try {
      const keys = parseRuntimeKeys(c.value);
      parsed = Object.fromEntries(
        [...keys].map(([id, key]) => [id, Buffer.from(key).toString('hex')]),
      );
    } catch (error) {
      if (!(error instanceof SigningError)) throw error;
      parsed = null;
      ({ message } = error);
    }
    expect(parsed).toEqual(c.keys);
    // The message never echoes the value, which holds secrets.
    expect(message).toBe(c.keys === null ? 'invalid signing input: runtimeKeys' : undefined);
  });
});

interface Response {
  name: string;
  keyId: string;
  status: number;
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  requestBodySha256: string;
  responseBodyHex: string;
  responseBodySha256: string;
  signingString: string;
  signature: string | null;
  verifyWith?: string;
}
interface ResponseVectors {
  responseKeys: { salt: string; info: string; keys: Record<string, string> };
  responseSign: Response[];
  responseVerify: { name: string; base: string; change: Partial<Response>; valid: boolean }[];
  responseInvalidInputs: (Omit<
    Response,
    'responseBodyHex' | 'signingString' | 'signature' | 'verifyWith'
  > & { error: string | null })[];
}
const responseVectors: ResponseVectors = JSON.parse(
  readFileSync(new URL('../../../protocol/fixtures/signing/vectors.json', import.meta.url), 'utf8'),
);

const responseKey = (keyId: string): Uint8Array => deriveResponseKey(secret(keyId));

/** Response string to sign the SDK rebuilds from what it sent and received, or undefined. */
function rebuildResponse(response: Response): string | undefined {
  try {
    return responseSigningString({
      ...response,
      responseBodySha256: bodySha256Hex(fromHex(response.responseBodyHex)),
    });
  } catch (error) {
    if (error instanceof SigningError) return undefined;
    throw error;
  }
}

describe('response keys', () => {
  it('derives the vectors’ keys with the documented salt and info', () => {
    expect(responseVectors.responseKeys.salt).toBe(RESPONSE_KEY_SALT);
    expect(responseVectors.responseKeys.info).toBe(RESPONSE_KEY_INFO);
    const derived = Object.fromEntries(
      Object.keys(responseVectors.responseKeys.keys).map((keyId) => [
        keyId,
        Buffer.from(responseKey(keyId)).toString('hex'),
      ]),
    );
    expect(derived).toEqual(responseVectors.responseKeys.keys);
  });

  it('refuses a short secret', () => {
    expect(() => deriveResponseKey(new Uint8Array(31))).toThrow(SigningError);
  });
});

describe('response sign vectors', () => {
  it.each(responseVectors.responseSign.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(bodySha256Hex(fromHex(c.responseBodyHex))).toBe(c.responseBodySha256);
    const input = responseSigningString(c);
    expect(input).toBe(c.signingString);
    expect(signResponse(responseKey(c.keyId), input)).toBe(c.signature);
    expect(verifyResponse(responseKey(c.keyId), input, c.signature)).toBe(true);
  });

  it('accepts a numeric timestamp', () => {
    const [c] = responseVectors.responseSign;
    if (!c) throw new Error('no response sign vectors');
    expect(responseSigningString({ ...c, timestamp: Number(c.timestamp) })).toBe(c.signingString);
    expect(() => responseSigningString({ ...c, status: 200.5 })).toThrow(SigningError);
  });

  it('never accepts a request signature as a response signature, or the reverse', () => {
    const [c] = responseVectors.responseSign;
    if (!c?.signature) throw new Error('no response sign vectors');
    expect(verify(secret(c.keyId), c.signingString, c.signature)).toBe(false);
    const requestTag = sign(secret(c.keyId), c.signingString);
    expect(verifyResponse(responseKey(c.keyId), c.signingString, requestTag)).toBe(false);
  });
});

describe('tampered responses', () => {
  it.each(responseVectors.responseVerify.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const base = responseVectors.responseSign.find((s) => s.name === c.base);
    if (!base) throw new Error(`unknown base ${c.base}`);
    const response: Response = { ...base, ...c.change };
    const input = rebuildResponse(response);
    const key = responseKey(response.verifyWith ?? response.keyId);
    const valid = input !== undefined && verifyResponse(key, input, response.signature);
    expect(valid).toBe(c.valid);
  });
});

describe('invalid response signing inputs', () => {
  it.each(responseVectors.responseInvalidInputs.map((c) => [c.name, c] as const))(
    '%s',
    (_name, c) => {
      let field: string | null = null;
      try {
        responseSigningString(c);
      } catch (error) {
        if (!(error instanceof SigningError)) throw error;
        field = error.field;
      }
      expect(field).toBe(c.error);
    },
  );
});

describe('entry points', () => {
  it('keeps node: modules out of the main entry point', () => {
    const seen = new Set<string>();
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      for (const [, specifier] of source.matchAll(/from '([^']+)'/g)) {
        if (specifier === undefined) continue;
        expect(specifier, `${file} imports ${specifier}`).not.toMatch(/^node:|signing/);
        if (specifier.startsWith('./')) visit(specifier);
      }
    };
    visit('./index.ts');
    expect(seen.size).toBeGreaterThan(3);
  });
});

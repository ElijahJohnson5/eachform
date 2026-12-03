import { describe, expect, it } from 'vitest';

import { SCHEMAS } from './generated/schemas.ts';
import {
  DOCUMENT_NAMES,
  MAX_BLOB_BYTES,
  PROTOCOL_VERSION,
  ProtocolError,
  parseDocument,
  validateSchema,
} from './index.ts';
import type { GuardResult } from './index.ts';
import { stageOf } from './testing.ts';

describe('protocol', () => {
  it('exposes protocol major version 1', () => {
    expect(PROTOCOL_VERSION).toBe(1);
  });

  it('uses MAX_BLOB_BYTES (32 MiB) as every blob size maximum', () => {
    expect(MAX_BLOB_BYTES).toBe(32 * 1024 * 1024);
    const maximums = JSON.stringify(SCHEMAS).match(/"size":\{[^{}]*"maximum":\d+/g) ?? [];
    expect(maximums.length).toBeGreaterThanOrEqual(2);
    for (const found of maximums) {
      expect(found.endsWith(`:${MAX_BLOB_BYTES}`)).toBe(true);
    }
  });

  it('compiles a validator for every document', () => {
    for (const name of DOCUMENT_NAMES) {
      expect(() => validateSchema(name, null)).toThrow(ProtocolError);
    }
  });

  it('parses a typed guard result', () => {
    const result: GuardResult = parseDocument(
      'guard-result',
      '{"allowed":false,"reasonCode":"x.y"}',
    );
    expect(result).toEqual({ allowed: false, reasonCode: 'x.y' });
  });

  it.each([
    ['limits', ' '.repeat(16 * 1024 + 1)],
    ['parse', '{"allowed":}'],
    ['schema', '{"allowed":true,"extra":1}'],
  ])('reports the %s stage', (stage, input) => {
    expect(stageOf(() => parseDocument('guard-result', input))).toBe(stage);
  });
});

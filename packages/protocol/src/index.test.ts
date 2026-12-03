import { describe, expect, it } from 'vitest';

import {
  DOCUMENT_NAMES,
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

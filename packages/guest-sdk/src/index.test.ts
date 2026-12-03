import { PROTOCOL_VERSION } from '@adaptive/protocol';
import { describe, expect, it } from 'vitest';

import { runGuard } from './guest-entry.ts';
import {
  defineGuard,
  isGuardResult,
  MAX_RESULT_BYTES,
  serializeGuardResult,
  SUPPORTED_PROTOCOL_VERSION,
  utf8ByteLength,
} from './index.ts';

describe('workspace wiring', () => {
  it('resolves @adaptive/protocol from source', () => {
    expect(SUPPORTED_PROTOCOL_VERSION).toBe(PROTOCOL_VERSION);
  });
});

describe('defineGuard', () => {
  it('returns a frozen guard definition', () => {
    const guard = defineGuard<{ n: number }>((envelope) => ({ allowed: envelope.input.n > 0 }));
    expect(guard.kind).toBe('guard');
    expect(Object.isFrozen(guard)).toBe(true);
  });
});

describe('serializeGuardResult', () => {
  it('accepts contract-shaped results', () => {
    expect(serializeGuardResult({ allowed: true })).toBe('{"allowed":true}');
    expect(
      serializeGuardResult({
        allowed: false,
        reasonCode: 'compliance.photos_missing',
        message: 'x',
      }),
    ).toBe('{"allowed":false,"reasonCode":"compliance.photos_missing","message":"x"}');
  });

  it.each([
    ['non-object', 'yes'],
    ['array', [true]],
    ['missing allowed', {}],
    ['string allowed', { allowed: 'true' }],
    ['extra field', { allowed: true, admin: true }],
    ['bad reason code', { allowed: false, reasonCode: 'Not A Code' }],
    ['long reason code', { allowed: false, reasonCode: 'a'.repeat(65) }],
    ['long message', { allowed: false, message: 'é'.repeat(501) }],
  ])('rejects %s', (_name, value) => {
    expect(() => serializeGuardResult(value)).toThrow(/guard result/);
    expect(isGuardResult(value)).toBe(false);
  });

  it('counts message length in code points', () => {
    expect(isGuardResult({ allowed: false, message: '😀'.repeat(500) })).toBe(true);
  });

  it('measures UTF-8 bytes', () => {
    expect(utf8ByteLength('aé€😀')).toBe(1 + 2 + 3 + 4);
    expect(MAX_RESULT_BYTES).toBe(16_384);
  });
});

describe('runGuard', () => {
  it('reads the envelope and writes the serialized result', () => {
    let output = '';
    const host = {
      inputString: () => JSON.stringify({ context: {}, input: { n: 2 } }),
      outputString: (value: string) => {
        output = value;
      },
    };
    runGuard(
      defineGuard<{ n: number }>((envelope) => ({ allowed: envelope.input.n > 1 })),
      host,
    );
    expect(output).toBe('{"allowed":true}');
  });

  it('throws instead of emitting an invalid result', () => {
    const host = { inputString: () => '{"context":{},"input":{}}', outputString: () => undefined };
    const withExtra = { allowed: true, extra: 1 };
    const bad = defineGuard<unknown>(() => withExtra);
    expect(() => runGuard(bad, host)).toThrow(/unknown field/);
  });
});

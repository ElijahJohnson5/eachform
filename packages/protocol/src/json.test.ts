import { describe, expect, it } from 'vitest';

import { checkLimits, parseJson, toBytes } from './json.ts';
import { stageOf } from './testing.ts';

const LIMITS = { maxBytes: 64, maxDepth: 3 };
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('checkLimits', () => {
  it('accepts input at the limits', () => {
    expect(stageOf(() => checkLimits(bytes('{"a":[{"b":1}]}'), LIMITS))).toBeUndefined();
    expect(stageOf(() => checkLimits(new Uint8Array(64), LIMITS))).toBeUndefined();
  });

  it('rejects one byte over', () => {
    expect(stageOf(() => checkLimits(new Uint8Array(65), LIMITS))).toBe('limits');
  });

  it('rejects one level too deep', () => {
    expect(stageOf(() => checkLimits(bytes('{"a":[{"b":[]}]}'), LIMITS))).toBe('limits');
  });

  it('ignores brackets inside strings and escapes', () => {
    expect(
      stageOf(() => checkLimits(bytes(String.raw`{"a":"[[[[{{{{\"[[[["}`), LIMITS)),
    ).toBeUndefined();
  });
});

describe('parseJson', () => {
  it('parses I-JSON', () => {
    expect(parseJson(bytes('{"a":[1,"x",null]}'))).toEqual({ a: [1, 'x', null] });
  });

  it.each([
    ['invalid UTF-8', new Uint8Array([0x22, 0xff, 0x22])],
    ['byte-order mark', new Uint8Array([0xef, 0xbb, 0xbf, 0x31])],
    ['escaped lone surrogate', bytes(String.raw`"\ud800"`)],
    ['number out of double range', bytes('1e400')],
    ['trailing garbage', bytes('{} x')],
    ['duplicate member names', bytes('{"a":{"b":1,"b":1}}')],
  ])('rejects %s at the parse stage', (_name, input) => {
    expect(stageOf(() => parseJson(input))).toBe('parse');
  });

  it('rejects strings that cannot be encoded as UTF-8', () => {
    expect(stageOf(() => toBytes('"\uD800"'))).toBe('parse');
  });
});

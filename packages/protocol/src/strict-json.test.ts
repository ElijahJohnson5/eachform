import { describe, expect, it } from 'vitest';

import { parseStrictJson } from './strict-json.ts';
import { stageOf } from './testing.ts';

/** Inputs on which the strict parser must agree with `JSON.parse` exactly. */
const ACCEPTED = [
  '0',
  '-0',
  '1E2',
  '1e-400',
  '9007199254740993',
  '1.00000000000000011102230246251565404236316680908203125',
  '1.00000000000000011102230246251565404236316680908203126',
  '333333333.33333329',
  '"\\u0061\\n\\t\\b\\f\\r\\"\\\\\\/"',
  '"\\ud83d\\ude00 café \\u0000"',
  ' \t\r\n{ "a" : [ 1 , { } , [ ] , null , true , false ] } \n',
  '{"a":1,"A":2,"b":{"a":1},"c":[{"a":1},{"a":2}]}',
  // NFC and NFD forms of the same letter are different names.
  '{"":0,"\u00e9":1,"e\u0301":2}',
  '{"__proto__":{"polluted":true},"constructor":1,"toString":2}',
  `${'['.repeat(64)}1${']'.repeat(64)}`,
];

/** Inputs `JSON.parse` also rejects. */
const SYNTAX_ERRORS = [
  '',
  ' ',
  `${String.fromCodePoint(0xfeff)}{}`,
  '{} x',
  '{}{}',
  '[1,]',
  '{"a":1,}',
  '{,}',
  '{"a" 1}',
  '{a:1}',
  "{'a':1}",
  '[01]',
  '[1.]',
  '[.5]',
  '[-]',
  '[+1]',
  '[1e]',
  '[0x1]',
  '[NaN]',
  '[Infinity]',
  '[tr]',
  '[True]',
  '[nul]',
  '["\\x41"]',
  '["\\u12"]',
  '["\\u12G4"]',
  '["a\u0001"]',
  '["a\nb"]',
  '["unterminated]',
  '[1 /* c */]',
  `${String.fromCodePoint(0xa0)}[]`,
];

/** Inputs `JSON.parse` accepts but the protocol profile rejects. */
const PROFILE_ERRORS = [
  '{"a":1,"a":1}',
  '{"a":1,"a":2}',
  '{"a":1,"\\u0061":2}',
  '{"\\/":1,"/":2}',
  '{"x":[{"y":{"a":1,"b":2,"a":3}}]}',
  '{"__proto__":1,"__proto__":2}',
  '"\\ud800"',
  '"\\udc00\\ud800"',
  '{"\\ud800":1}',
  '"\\ud83d\\u0041"',
  '1e400',
  '[-1e400]',
];

const nested = (depth: number): string => `${'['.repeat(depth)}${']'.repeat(depth)}`;

describe('parseStrictJson', () => {
  it.each(ACCEPTED)('agrees with JSON.parse on %s', (text) => {
    expect(parseStrictJson(text)).toStrictEqual(JSON.parse(text));
  });

  it.each(SYNTAX_ERRORS)('rejects %j like JSON.parse', (text) => {
    expect(() => JSON.parse(text)).toThrow(SyntaxError);
    expect(stageOf(() => parseStrictJson(text))).toBe('parse');
  });

  it.each(PROFILE_ERRORS)('rejects %s at the parse stage', (text) => {
    expect(stageOf(() => parseStrictJson(text))).toBe('parse');
  });

  it('keeps __proto__ as an own data member', () => {
    const value = parseStrictJson('{"__proto__":{"polluted":true}}');
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.entries(value ?? {})).toEqual([['__proto__', { polluted: true }]]);
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it('caps nesting like serde_json (127 levels)', () => {
    expect(stageOf(() => parseStrictJson(nested(127)))).toBeUndefined();
    expect(stageOf(() => parseStrictJson(nested(128)))).toBe('parse');
  });

  it('agrees with JSON.parse on generated documents without duplicates', () => {
    // Deterministic xorshift so failures reproduce.
    let seed = 0x2545f491;
    const next = (bound: number): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % bound;
    };
    const atoms = ['0', '-1.5e3', '123456789.123456789', 'true', 'null', '"x\\u00e9\\n"', '"😀"'];
    const generate = (depth: number): string => {
      const kind = depth > 4 ? 0 : next(3);
      if (kind === 0) return atoms[next(atoms.length)] ?? 'null';
      const count = next(4);
      if (kind === 1) {
        return `[${Array.from({ length: count }, () => generate(depth + 1)).join(' , ')}]`;
      }
      const members = Array.from({ length: count }, (_, i) => `"k${i}":${generate(depth + 1)}`);
      return `{ ${members.join(',')} }`;
    };
    for (let i = 0; i < 500; i += 1) {
      const text = generate(0);
      expect({ text, value: parseStrictJson(text) }).toStrictEqual({
        text,
        value: JSON.parse(text),
      });
    }
  });
});

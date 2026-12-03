import { readFileSync } from 'node:fs';

import {
  DOCUMENTS,
  PROTOCOL_VERSION,
  SCHEMA_BASE_URI,
  SCHEMAS,
  parseDocument,
} from '@adaptive/protocol';
import { describe, expect, it } from 'vitest';

import { runGuard } from './guest-entry.ts';
import {
  defineGuard,
  isGuardResult,
  MAX_ENVELOPE_BYTES,
  MAX_MESSAGE_CODE_POINTS,
  MAX_RESULT_BYTES,
  MESSAGE_PATTERN,
  REASON_CODE_PATTERN,
  serializeGuardResult,
  SUPPORTED_PROTOCOL_VERSION,
  utf8ByteLength,
} from './index.ts';

const fixturesUrl = new URL('../../../protocol/fixtures/', import.meta.url);
const readFixture = (path: string): string => readFileSync(new URL(path, fixturesUrl), 'utf8');

interface Expectations {
  valid: Record<string, unknown>;
  invalid: Record<string, unknown>;
}
const expectations: Expectations = JSON.parse(readFixture('expectations.json'));
const resultFixtures = (kind: 'valid' | 'invalid'): string[] =>
  Object.keys(expectations[kind]).filter((path) => path.startsWith(`${kind}/guard-result/`));

/** A keyword of a definition in `common.schema.json`. */
function commonDefinition(name: string, keyword: string): unknown {
  const common = SCHEMAS.find((schema) => schema.$id === `${SCHEMA_BASE_URI}common.schema.json`);
  const defs: unknown = common?.['$defs'];
  const def: unknown =
    typeof defs === 'object' && defs !== null ? Reflect.get(defs, name) : undefined;
  return typeof def === 'object' && def !== null ? Reflect.get(def, keyword) : undefined;
}

describe('workspace wiring', () => {
  it('resolves @adaptive/protocol from source', () => {
    expect(SUPPORTED_PROTOCOL_VERSION).toBe(PROTOCOL_VERSION);
  });
});

describe('guest-side limits', () => {
  // Copied into the guest (no protocol runtime code in the bundle); must equal the protocol's.
  it('equal the protocol schema and registry', () => {
    expect(REASON_CODE_PATTERN.source).toBe(commonDefinition('reasonCode', 'pattern'));
    expect(MAX_MESSAGE_CODE_POINTS).toBe(commonDefinition('message', 'maxLength'));
    expect(MESSAGE_PATTERN.source).toBe(commonDefinition('message', 'pattern'));
    expect(MAX_RESULT_BYTES).toBe(DOCUMENTS['guard-result'].maxBytes);
    expect(MAX_ENVELOPE_BYTES).toBe(DOCUMENTS['guard-envelope'].maxBytes);
  });

  it.each(resultFixtures('valid'))('accept %s and emit a valid guard-result', (path) => {
    const value: unknown = JSON.parse(readFixture(path));
    expect(parseDocument('guard-result', serializeGuardResult(value))).toEqual(value);
  });

  it.each(resultFixtures('invalid'))('reject %s', (path) => {
    expect(isGuardResult(JSON.parse(readFixture(path)))).toBe(false);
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

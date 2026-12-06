// The command probe's answer: what is accepted, what is refused and why, and that the schema
// shipped for host authors names exactly the members the parser checks.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { digestJson } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { PROBE_KEYS, parseProbeAnswer } from './probe-answer.ts';
import { REFERENCE_EXPORTS, referenceAnswer } from './probe-test-fixtures.ts';
import type { ProbeResult } from './probe.ts';

const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

const DELETE = Symbol('delete');

/** The reference answer with the member at `path` set to `value` (or deleted). */
function changed(path: readonly string[], value: unknown): Uint8Array {
  const answer = structuredClone(referenceAnswer());
  let parent: object = answer;
  for (const key of path.slice(0, -1)) parent = Object(Reflect.get(parent, key));
  const last = path.at(-1) ?? '';
  if (value === DELETE) Reflect.deleteProperty(parent, last);
  else Reflect.set(parent, last, value);
  return bytes(answer);
}

const committed = (name: string): unknown =>
  JSON.parse(readFileSync(join(REFERENCE_EXPORTS, name), 'utf8'));

/** `names` as a sorted list (schema `required` lists are JSON, so strings). */
const sorted = (names: readonly unknown[]): string[] =>
  names.map(String).toSorted((a, b) => a.localeCompare(b));

const properties = (value: unknown): string[] =>
  sorted(Object.keys(Object(Reflect.get(Object(value), 'properties'))));

function refusal(result: ProbeResult): string {
  if (result.ok) throw new Error('accepted');
  expect(result.stage).toBe('answer');
  return result.error;
}

describe('parseProbeAnswer', () => {
  it('accepts an answer and digests contract and catalog as the TS server SDK does', () => {
    const result = parseProbeAnswer(bytes(referenceAnswer()));
    if (!result.ok) throw new Error(result.error);
    expect(result.contract?.digest).toBe(digestJson(committed('fieldservice.contract.json')));
    expect(result.catalog?.digest).toBe(digestJson(committed('fieldservice.catalog.json')));
    // The catalog names the contract it was derived from: the same digest.
    expect(Reflect.get(Object(result.catalog?.document), 'contract')).toBe(result.contract?.digest);
    expect(result.description).toMatchObject({ appId: 'fieldservice', environment: 'development' });
    expect([result.exportName, result.users, result.warnings]).toEqual(['command', [], []]);
  });

  it('allows whitespace around the object and no warnings member', () => {
    const answer = referenceAnswer();
    delete answer['warnings'];
    const text = `\n${JSON.stringify(answer, null, 2)}\n`;
    expect(parseProbeAnswer(new TextEncoder().encode(text)).ok).toBe(true);
  });

  it.each([
    ['nothing', new Uint8Array(), 'printed nothing'],
    ['log lines', new TextEncoder().encode('Compiling\n{}'), 'not one JSON object'],
    ['two objects', new TextEncoder().encode('{}{}'), 'not one JSON object'],
    ['duplicate members', new TextEncoder().encode('{"a":1,"a":2}'), 'not one JSON object'],
    ['an array', bytes([]), 'must be an object'],
  ])('refuses %s', (_, input, message) => {
    expect(refusal(parseProbeAnswer(input))).toContain(message);
  });

  it.each([
    ['another probe version', ['probeVersion'], 2, 'probeVersion 2 is not supported'],
    ['an unknown member', ['health'], {}, 'unknown member "health"'],
    ['no describe', ['describe'], DELETE, 'lacks "describe"'],
    [
      'an unknown describe member',
      ['describe', 'url'],
      'http://runtime',
      'describe has an unknown member "url"',
    ],
    [
      'a missing registration kind',
      ['describe', 'registrations', 'blocks'],
      DELETE,
      'describe.registrations lacks "blocks"',
    ],
    ['a bad resolver', ['describe', 'resolver'], 'session', 'describe.resolver must be one of'],
    ['a string flag', ['describe', 'runtime'], 'yes', 'describe.runtime must be true or false'],
    [
      'an invalid contract',
      ['contract', 'slots'],
      DELETE,
      'contract is not a valid contract-bundle',
    ],
    [
      'an invalid catalog',
      ['catalog', 'catalogVersion'],
      9,
      'catalog is not a valid capability-catalog',
    ],
    [
      'a contract for another app',
      ['describe', 'appId'],
      'shop',
      'contract is for fieldservice/development, describe says shop/development',
    ],
    [
      'a catalog of another contract',
      ['catalog', 'contract'],
      `sha256:${'0'.repeat(64)}`,
      "but the contract's digest is",
    ],
    ['a long warning', ['warnings'], ['x'.repeat(1001)], 'warnings[0] must be a string'],
  ] as const)('refuses %s', (_, path, value, message) => {
    expect(refusal(parseProbeAnswer(changed(path, value)))).toContain(message);
  });
});

describe('eachform-probe.schema.json', () => {
  const schema = JSON.parse(
    readFileSync(new URL('../eachform-probe.schema.json', import.meta.url), 'utf8'),
  );

  it('names the members the parser checks, and requires the same ones', () => {
    const describeSchema = schema.$defs.describe;
    expect(properties(schema)).toEqual(sorted(PROBE_KEYS.top));
    expect(sorted(schema.required)).toEqual(sorted(PROBE_KEYS.required));
    expect(properties(describeSchema)).toEqual(sorted(PROBE_KEYS.describe));
    expect(sorted(describeSchema.required)).toEqual(sorted(PROBE_KEYS.describe));
    expect(properties(describeSchema.properties.studio)).toEqual(sorted(PROBE_KEYS.studio));
    expect(properties(describeSchema.properties.registrations)).toEqual(
      sorted(PROBE_KEYS.registrations),
    );
    expect(sorted(describeSchema.properties.registrations.required)).toEqual(
      sorted(PROBE_KEYS.registrations),
    );
  });
});

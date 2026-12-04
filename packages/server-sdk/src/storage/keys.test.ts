import { describe, expect, it } from 'vitest';

import { compareKeys, prefixUpperBound } from './adapter.ts';
import {
  KeyError,
  collectionKeys,
  encodeIndexValue,
  escapeSegment,
  schemaRegistryKey,
  segment,
  systemKey,
  tenantPrefix,
} from './keys.ts';
/** U+FFFD and U+E000 (private use): BMP code points above the surrogates, spelled out because
 * the formatter would print them raw. Astral code points must sort after them. */
const REPLACEMENT = String.fromCodePoint(0xfffd);
const PRIVATE_USE = String.fromCodePoint(0xe000);

const scope = { appId: 'app_fieldservice', environment: 'production' };

describe('escapeSegment', () => {
  it('keeps [A-Za-z0-9_.-] and percent-encodes every other UTF-8 byte', () => {
    expect(escapeSegment('job_1-a.b')).toBe('job_1-a.b');
    expect(escapeSegment('a/b')).toBe('a%2Fb');
    expect(escapeSegment('100%')).toBe('100%25');
    expect(escapeSegment('é')).toBe('%C3%A9');
    expect(escapeSegment('😀')).toBe('%F0%9F%98%80');
    expect(escapeSegment('a b:c@d|e+f=g')).toBe('a%20b%3Ac%40d%7Ce%2Bf%3Dg');
  });

  it('never produces a separator or a dot segment', () => {
    for (const value of ['/', '//', '../', '..', '.', '%2F', '\\', '∕', 'a/../b']) {
      const escaped = escapeSegment(value);
      expect(escaped).not.toContain('/');
      expect(escaped).not.toBe('.');
      expect(escaped).not.toBe('..');
    }
    expect(escapeSegment('..')).toBe('%2E%2E');
  });

  it('is injective on tricky pairs', () => {
    const values = ['a/b', 'a%2Fb', 'a%252Fb', 'a.b', 'a%2Eb', 'é', '%C3%A9', '..', '%2E%2E'];
    const escaped = values.map(escapeSegment);
    expect(new Set(escaped).size).toBe(values.length);
  });

  it('rejects empty, ill-formed and over-long segments', () => {
    expect(() => escapeSegment('')).toThrow(KeyError);
    expect(() => escapeSegment('\uD800')).toThrow(KeyError);
    expect(() => escapeSegment('/'.repeat(200))).toThrow(KeyError);
  });
});

describe('segment', () => {
  it('validates each trusted input against its pattern and length', () => {
    expect(segment('tenantId', 'org/42:eu')).toBe('org%2F42%3Aeu');
    expect(segment('recordId', 'job_1')).toBe('job_1');
    for (const [kind, value] of [
      ['tenantId', ''],
      ['tenantId', '/leading'],
      ['tenantId', 'x'.repeat(129)],
      ['tenantId', 'ten ant'],
      ['tenantId', 'tenant\u0000'],
      ['recordId', '../x'],
      ['recordId', 'a/b'],
      ['recordId', 'x'.repeat(65)],
      ['recordId', 'é'],
      ['feature', 'Feature'],
      ['feature', 'a--b'],
      ['collection', 'Inspections'],
      ['collection', 'a_b'],
      ['environment', 'Prod'],
    ] as const) {
      expect(() => segment(kind, value), `${kind} ${value}`).toThrow(KeyError);
    }
    expect(() => segment('tenantId', 42)).toThrow(KeyError);
  });
});

describe('collectionKeys', () => {
  const keys = collectionKeys(scope, 'tenant-a', 'installation-compliance', 'inspections');

  it('follows the draft layout', () => {
    expect(keys.record('job_1')).toBe(
      'eachform/v1/app_fieldservice/production/tenant-a/installation-compliance/inspections/r/job_1',
    );
    expect(keys.records).toBe(
      'eachform/v1/app_fieldservice/production/tenant-a/installation-compliance/inspections/r/',
    );
    expect(keys.indexEntry('jobId', 'job_1', 'rec')).toBe(
      'eachform/v1/app_fieldservice/production/tenant-a/installation-compliance/inspections/i/jobId/s.job_1/rec',
    );
    expect(keys.meta).toBe(
      'eachform/v1/app_fieldservice/production/tenant-a/installation-compliance/inspections/m',
    );
    expect(schemaRegistryKey(scope, 'tenant-a', 'installation-compliance', 'inspections')).toBe(
      'eachform/v1/app_fieldservice/production/tenant-a/_sys/schema/installation-compliance/inspections',
    );
  });

  it('keeps every tenant inside its own prefix, whatever its id looks like', () => {
    const tenants = [
      'tenant-a',
      'tenant-a/installation-compliance',
      'tenant-a/installation-compliance/inspections/r',
      'tenant-a/',
      'tenant-a.',
      'tenant-a=',
      'tenant-ab',
      'tenant-a/../tenant-a',
    ];
    const prefixes = tenants.map((tenant) => tenantPrefix(scope, tenant));
    for (const [index, prefix] of prefixes.entries()) {
      const others = prefixes.filter((_, other) => other !== index);
      expect(others.filter((otherPrefix) => otherPrefix.startsWith(prefix))).toEqual([]);
      const record = collectionKeys(scope, tenants[index] ?? '', 'f', 'c').record('x');
      expect(record.startsWith(prefix)).toBe(true);
      expect(record.split('/')).toHaveLength(9);
    }
  });

  it('keeps records, index entries and meta apart', () => {
    const record = keys.record('i');
    expect(record.startsWith(keys.records)).toBe(true);
    expect(keys.indexEntry('jobId', 'r', 'x').startsWith(keys.records)).toBe(false);
    expect(keys.meta.startsWith(keys.records)).toBe(false);
    // An index value can never reach another field's or value's prefix.
    const crafted = keys.indexEntry('jobId', 'a/x', 'rec');
    expect(crafted.startsWith(keys.indexPrefix('jobId', 'a'))).toBe(false);
    expect(crafted.startsWith(keys.indexPrefix('jobId', 'a/x'))).toBe(true);
  });

  it('rejects untrusted shapes', () => {
    expect(() => keys.record('../m')).toThrow(KeyError);
    expect(() => keys.indexEntry('../x', 'v', 'id')).toThrow(KeyError);
    expect(() => collectionKeys(scope, 'tenant a', 'f', 'c')).toThrow(KeyError);
    expect(() => collectionKeys({ ...scope, environment: '../x' }, 't', 'f', 'c')).toThrow(
      KeyError,
    );
  });
});

describe('encodeIndexValue', () => {
  it('tags types so equal-looking values of different types never meet', () => {
    const values = ['1', 1, 'true', true, 'b.true', 's.1', 'n.1', '', 0, false, 'false'];
    const encoded = values.map(encodeIndexValue);
    expect(new Set(encoded).size).toBe(values.length);
    expect(encodeIndexValue(-0)).toBe(encodeIndexValue(0));
  });

  it('hashes long strings to a bounded segment', () => {
    const long = 'x'.repeat(5000);
    expect(encodeIndexValue(long)).toMatch(/^h\.[0-9a-f]{64}$/);
    expect(encodeIndexValue('é'.repeat(100))).toMatch(/^h\./);
    expect(encodeIndexValue('short value')).toBe('s.short%20value');
  });

  it('rejects non-scalars', () => {
    for (const value of [null, undefined, {}, [], Number.NaN, Infinity, '\uDC00']) {
      expect(() => encodeIndexValue(value)).toThrow(KeyError);
    }
  });
});

describe('systemKey', () => {
  it('builds tenant-scoped keys in a reserved namespace', () => {
    expect(systemKey(scope, 'tenant-a', 'idempotency', ['jobs.recordInspection', 'a/b'])).toBe(
      'eachform/v1/app_fieldservice/production/tenant-a/_sys/idempotency/jobs.recordInspection/a%2Fb',
    );
    expect(() => systemKey(scope, 'tenant-a', '_x', ['a'])).toThrow(KeyError);
    expect(() => systemKey(scope, 'tenant-a', 'idempotency', [])).toThrow(KeyError);
  });
});

describe('key order helpers', () => {
  it('compares by code point', () => {
    const keys = [PRIVATE_USE, '😀', 'z', REPLACEMENT, 'a', ''];
    expect(keys.toSorted(compareKeys)).toEqual(['', 'a', 'z', PRIVATE_USE, REPLACEMENT, '😀']);
  });

  it('finds the smallest key after every key with a prefix', () => {
    expect(prefixUpperBound('a/')).toBe('a0');
    expect(prefixUpperBound('')).toBeUndefined();
    expect(prefixUpperBound(`a${String.fromCodePoint(0xd7ff)}`)).toBe(`a${PRIVATE_USE}`);
    expect(prefixUpperBound('a😀')).toBe('a😁');
    expect(prefixUpperBound('a\u{10FFFF}')).toBe('b');
    expect(prefixUpperBound('\u{10FFFF}')).toBeUndefined();
  });
});

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { canonicalBytes, canonicalize, digestBytes, digestJson } from './canonical.ts';

interface Vectors {
  documents: { name: string; input: string; canonical: string }[];
  numbers: { ieee754: string; canonical: string }[];
}

// Shared with crates/protocol/tests/canonical.rs.
const vectors: Vectors = JSON.parse(
  readFileSync(
    new URL('../../../protocol/fixtures/canonical/rfc8785.json', import.meta.url),
    'utf8',
  ),
);

function fromBits(hex: string): number {
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt(`0x${hex}`));
  return view.getFloat64(0);
}

describe('canonicalize (RFC 8785)', () => {
  it.each(vectors.documents)('canonicalizes $name', ({ input, canonical }) => {
    const value: unknown = JSON.parse(input);
    expect(canonicalize(value)).toBe(canonical);
    expect(canonicalBytes(value)).toEqual(new TextEncoder().encode(canonical));
  });

  it.each(vectors.numbers)(
    'serializes IEEE 754 $ieee754 as $canonical',
    ({ ieee754, canonical }) => {
      expect(canonicalize(fromBits(ieee754))).toBe(canonical);
    },
  );

  it('covers every vector', () => {
    expect(vectors.documents.length).toBeGreaterThanOrEqual(6);
    expect(vectors.numbers).toHaveLength(24);
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['undefined member', { a: undefined }],
    ['bigint', 1n],
    ['lone surrogate', '\uD800'],
    ['lone surrogate key', { '\uDC00': 1 }],
    ['Date', new Date(0)],
    ['Map', new Map()],
  ])('rejects %s instead of coercing it', (_name, value) => {
    expect(() => canonicalize(value)).toThrow(TypeError);
  });
});

describe('digests', () => {
  it('hashes empty input like sha256', () => {
    expect(digestBytes(new Uint8Array())).toBe(
      'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });

  it('is independent of member order and whitespace', () => {
    expect(digestJson({ b: 1, a: [true, null] })).toBe(
      digestJson(JSON.parse('{"a":[true,null] ,"b":1.0}')),
    );
  });
});

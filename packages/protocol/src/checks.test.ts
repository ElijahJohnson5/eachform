import { describe, expect, it } from 'vitest';

import { base64Decode, base64Encode, base64urlDecode, base64urlEncode } from './encoding.ts';
import {
  MAX_SOURCE_BUNDLE_BYTES,
  MAX_SOURCE_FILE_BYTES,
  checkSemantics,
  parseDocument,
} from './index.ts';
import { stageOf } from './testing.ts';

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

describe('base64 codecs', () => {
  it('round-trips known vectors', () => {
    const vectors = [
      ['', ''],
      ['a', 'YQ=='],
      ['ab', 'YWI='],
      ['abc', 'YWJj'],
      ['abcd', 'YWJjZA=='],
      ['abcde', 'YWJjZGU='],
      ['abcdef', 'YWJjZGVm'],
    ] as const;
    for (const [plain, encoded] of vectors) {
      expect(base64Encode(text(plain))).toBe(encoded);
      expect(base64Decode(encoded)).toEqual(text(plain));
      const url = encoded.replaceAll('=', '');
      expect(base64urlEncode(text(plain))).toBe(url);
      expect(base64urlDecode(url)).toEqual(text(plain));
    }
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(base64Decode(base64Encode(all))).toEqual(all);
    expect(base64urlDecode(base64urlEncode(all))).toEqual(all);
  });

  it('rejects non-canonical text', () => {
    for (const bad of [
      'Zh==',
      'Zm9=',
      'Zg',
      'Zg=',
      'Z===',
      'Zm9v\n',
      'Zm 9v',
      'Zm9v====',
      '-_8=',
    ]) {
      expect({ bad, decoded: base64Decode(bad) }).toEqual({ bad, decoded: undefined });
    }
    for (const bad of ['Zh', 'Zm9', 'Zg==', 'Z', '+/8', 'Zm9v=', ' Zm9v']) {
      expect({ bad, decoded: base64urlDecode(bad) }).toEqual({ bad, decoded: undefined });
    }
  });
});

const bundle = (files: Record<string, string>): unknown => ({
  protocol: 1,
  feature: 'big',
  files: { 'feature.json': base64Encode(text('{}')), ...files },
});
const ascii = (length: number): string => base64Encode(new Uint8Array(length).fill(0x61));

describe('source bundle sizes', () => {
  it('accepts a file of exactly 256 KiB and rejects one byte more', () => {
    expect(
      stageOf(() =>
        checkSemantics('source-bundle', bundle({ 'a.ts': ascii(MAX_SOURCE_FILE_BYTES) })),
      ),
    ).toBeUndefined();
    expect(
      stageOf(() =>
        parseDocument(
          'source-bundle',
          JSON.stringify(bundle({ 'a.ts': ascii(MAX_SOURCE_FILE_BYTES + 1) })),
        ),
      ),
    ).toBe('semantic');
  });

  it('rejects more than 1 MiB in total', () => {
    const quarter = MAX_SOURCE_BUNDLE_BYTES / 4;
    const files = { 'a.ts': ascii(quarter), 'b.ts': ascii(quarter), 'c.ts': ascii(quarter) };
    expect(
      stageOf(() =>
        checkSemantics('source-bundle', bundle({ ...files, 'd.ts': ascii(quarter - 2) })),
      ),
    ).toBeUndefined();
    expect(
      stageOf(() =>
        checkSemantics('source-bundle', bundle({ ...files, 'd.ts': ascii(quarter - 1) })),
      ),
    ).toBe('semantic');
  });
});

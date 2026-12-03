// installationIndexFor against the shared vectors in protocol/fixtures/installations/index-for.json
// (also asserted by crates/protocol/tests/installations.rs), and the UTC helpers.
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  formatUtcSeconds,
  indexHasGuard,
  installationIndexFor,
  parseUtcSeconds,
  validateValue,
} from './index.ts';
import type { FeatureManifest } from './index.ts';

interface Case {
  readonly name: string;
  readonly snapshot: unknown;
  readonly manifests: Readonly<Record<string, unknown>>;
  readonly expected: unknown;
}

const vectors: { cases: Case[] } = JSON.parse(
  readFileSync(
    new URL('../../../protocol/fixtures/installations/index-for.json', import.meta.url),
    'utf8',
  ),
);

describe('installationIndexFor', () => {
  it.each(vectors.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const { snapshot, expected } = c;
    validateValue('installation-snapshot', snapshot);
    validateValue('installation-index', expected);
    const manifests = new Map<string, FeatureManifest>();
    for (const [digest, manifest] of Object.entries(c.manifests)) {
      validateValue('feature-manifest', manifest);
      manifests.set(digest, manifest);
    }
    const index = installationIndexFor(snapshot, manifests);
    expect(index).toEqual(expected);
    expect(indexHasGuard(index, 'tenant-c', 'job.beforeComplete')).toBe(false);
  });

  it('needs every manifest', () => {
    const snapshot = vectors.cases[0]?.snapshot;
    validateValue('installation-snapshot', snapshot);
    expect(() => installationIndexFor(snapshot, new Map())).toThrow(/no manifest/u);
  });
});

describe('UTC seconds', () => {
  it('parses and formats known instants', () => {
    const cases = [
      ['1970-01-01T00:00:00Z', 0],
      ['2000-02-29T23:59:59Z', 951_868_799],
      ['2026-12-03T10:00:00Z', 1_796_292_000],
      ['1969-12-31T23:59:59Z', -1],
      ['0000-01-01T00:00:00Z', -62_167_219_200],
      ['0099-12-31T23:59:59Z', -59_011_459_201],
      ['9999-12-31T23:59:59Z', 253_402_300_799],
    ] as const;
    for (const [text, seconds] of cases) {
      expect({ text, seconds: parseUtcSeconds(text) }).toEqual({ text, seconds });
      expect(formatUtcSeconds(seconds)).toBe(text);
    }
  });

  it('rejects impossible dates and other shapes', () => {
    for (const bad of [
      '2026-02-29T00:00:00Z',
      '1900-02-29T00:00:00Z',
      '2026-04-31T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-00-01T00:00:00Z',
      '2026-12-00T00:00:00Z',
      '2026-12-03T24:00:00Z',
      '2026-12-03T10:60:00Z',
      '2026-12-03T10:00:60Z',
      '2026-12-03T10:00:00.000Z',
      '2026-12-03T10:00:00+00:00',
      '2026-12-03 10:00:00Z',
      '+026-12-03T10:00:00Z',
    ]) {
      expect({ bad, seconds: parseUtcSeconds(bad) }).toEqual({ bad, seconds: undefined });
    }
    expect(parseUtcSeconds('2400-02-29T00:00:00Z')).toBeDefined();
  });
});

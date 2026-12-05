// Cross-document checks: the same /protocol/fixtures/compatibility cases are asserted here and in
// crates/protocol/tests/compat.rs. Both must report exactly the recorded issues, in order.

import { readFileSync, readdirSync } from 'node:fs';

import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

import {
  FIELD_KIND_KEYWORDS,
  checkStorageCompatibility,
  checkTreeStorage,
  validateValue,
} from './index.ts';
import type { Issue } from './index.ts';

interface Case {
  readonly name: string;
  readonly previous: unknown;
  readonly next: unknown;
  readonly tree: unknown;
  readonly storage: unknown;
  readonly issues: readonly Issue[];
}

function cases(file: string): Case[] {
  const url = new URL(`../../../protocol/fixtures/compatibility/${file}`, import.meta.url);
  const fixture: { cases: Case[] } = JSON.parse(readFileSync(url, 'utf8'));
  return fixture.cases;
}

describe('collection compatibility', () => {
  const all = cases('collections.json');

  it('has cases', () => {
    expect(all.length).toBeGreaterThan(10);
  });

  it.each(all.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const { previous, next } = c;
    validateValue('feature-storage', previous);
    validateValue('feature-storage', next);
    expect(checkStorageCompatibility(previous, next)).toEqual(c.issues);
  });
});

describe('tree against storage', () => {
  const all = cases('ui-tree-storage.json');

  it('has cases', () => {
    expect(all.length).toBeGreaterThan(10);
  });

  it.each(all.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const { tree, storage } = c;
    validateValue('ui-tree', tree);
    validateValue('feature-storage', storage);
    expect(checkTreeStorage(tree, storage)).toEqual(c.issues);
  });
});

describe('record schemas', () => {
  const dir = new URL('../../../protocol/fixtures/valid/feature-storage/', import.meta.url);
  const records = readdirSync(dir).flatMap((file) => {
    const storage: { collections: Record<string, { record: object }> } = JSON.parse(
      readFileSync(new URL(file, dir), 'utf8'),
    );
    return Object.entries(storage.collections).map(
      ([name, c]) => [`${file} ${name}`, c.record] as const,
    );
  });

  it.each(records)('%s compiles with Ajv strict mode', (_name, record) => {
    const ajv = new Ajv2020({ strict: true, validateFormats: false });
    // The field kind annotations (ADR-0035): keywords a strict validator must be told about.
    for (const keyword of FIELD_KIND_KEYWORDS) ajv.addKeyword({ keyword, schemaType: 'string' });
    expect(ajv.validateSchema(record)).toBe(true);
    expect(() => ajv.compile(record)).not.toThrow();
  });
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  catalogConditions,
  catalogKinds,
  unmappedNextToInput,
  unstyledKinds,
} from './doctor-kinds.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function app(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'eachform-doctor-kinds-'));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const KINDS = ['date', 'money', 'reference'];

describe('doctor: field kind components', () => {
  it('reads the kinds a catalog supports', () => {
    expect(
      catalogKinds({ storage: { fieldTypes: ['string', 'date', 'money', 'enum', 'longText'] } }),
    ).toEqual(['date', 'money', 'longText']);
    expect(catalogKinds({ storage: undefined })).toEqual([]);
  });

  it('names the kind components an app that styles inputs leaves unmapped', () => {
    const root = app({
      'src/ui/components.tsx': `'use client';\nexport const ui = { Input: () => null, DateInput: () => null };\n`,
      'src/server/other.ts': 'export const MoneyInput = 1;\n',
    });
    expect(unstyledKinds(root, KINDS)).toEqual(['MoneyInput', 'ReferenceSelect']);
  });

  it('asks for Reveal when the catalog supports conditions and inputs are styled (ADR-0037)', () => {
    expect(catalogConditions({ storage: { expressions: ['conditions', 'computed'] } })).toBe(true);
    expect(catalogConditions({ storage: { expressions: ['computed'] } })).toBe(false);
    expect(catalogConditions({ storage: {} })).toBe(false);
    const styled = app({
      'src/ui/components.tsx': `'use client';\nexport const ui = { Input: () => null };\n`,
    });
    expect(unmappedNextToInput(styled, ['Reveal'])).toEqual(['Reveal']);
    const mapped = app({
      'src/ui/components.tsx': `'use client';\nexport const ui = { Input: () => null, Reveal: () => null };\n`,
    });
    expect(unmappedNextToInput(mapped, ['Reveal'])).toEqual([]);
  });

  it('says nothing when the app keeps the default controls', () => {
    const root = app({ 'src/ui/components.tsx': `'use client';\nexport const ui = {};\n` });
    expect(unstyledKinds(root, KINDS)).toEqual([]);
  });
});

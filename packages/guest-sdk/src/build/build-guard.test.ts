import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { bundleGuard } from './build-guard.ts';

let dir = '';

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'guest-bundle-test-'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function source(name: string, contents: string): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, contents);
  return file;
}

describe('bundleGuard', () => {
  it('bundles a guard with the SDK into ES2020 CommonJS exporting evaluate', async () => {
    const file = await source(
      'ok.ts',
      `import { defineGuard } from '@adaptive/guest';
       export const guard = defineGuard<{ v: number }>((e) => ({ allowed: e.input.v > 0 }));`,
    );
    const bundle = await bundleGuard({ source: file });
    expect(bundle).toContain('module.exports');
    expect(bundle).toContain('evaluate');
    expect(bundle).toContain('serializeGuardResult');
    expect(bundle).not.toMatch(/\brequire\(/);
    // The SDK imports @adaptive/protocol for types only; none of its runtime may reach the guest.
    expect(bundle).not.toMatch(/ajv|noble|sha256|adaptive\.invalid|PROTOCOL_VERSION/i);
  });

  it.each([
    [
      'node built-ins',
      `import { readFileSync } from 'node:fs'; export const guard = readFileSync;`,
    ],
    ['npm packages', `import leftPad from 'left-pad'; export const guard = leftPad;`],
    [
      'other workspace packages',
      `import { PROTOCOL_VERSION } from '@adaptive/protocol'; export const guard = PROTOCOL_VERSION;`,
    ],
  ])('rejects imports of %s', async (_name, contents) => {
    const file = await source(`bad-${Math.abs(contents.length)}.ts`, contents);
    await expect(bundleGuard({ source: file })).rejects.toThrow(/restricted/);
  });

  it('requires a `guard` export', async () => {
    const file = await source('no-guard.ts', `export const other = 1;`);
    await expect(bundleGuard({ source: file })).rejects.toThrow(/guard/);
  });
});

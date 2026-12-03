/**
 * WP-B-R security review: build-time proofs of concept (docs/phase0/sandbox-review.md).
 *
 * Skipped tests assert the property the guard build **should** have and currently fail; that
 * failure is the proof of concept. Reproduce by changing `it.skip` to `it` and running
 * `mise x -- vitest run packages/guest-sdk/src/build/review-build.test.ts` (finding 5 also needs
 * `extism-js` and Binaryen on PATH, which `mise x` provides). Un-skip a test once its finding is
 * fixed.
 */
/* oxlint-disable vitest/no-disabled-tests -- WP-B-R proofs of concept stay skipped until fixed */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildGuard, bundleGuard } from './build-guard.ts';

const CANARY = 'wp-b-r-build-secret-canary';

let dir = '';

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'guest-review-test-'));
  // Something the build machine holds that is not part of the guard's sources.
  await mkdir(join(dir, 'secrets'));
  await writeFile(join(dir, 'secrets', 'credentials.txt'), `${CANARY}\n`);
  await mkdir(join(dir, 'feature'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function guard(name: string, contents: string): Promise<string> {
  const file = join(dir, 'feature', name);
  await writeFile(file, contents);
  return file;
}

/** Bundle text, or '' when the bundler rejects the guard (the desired outcome here). */
async function bundleOrEmpty(source: string): Promise<string> {
  try {
    return await bundleGuard({ source });
  } catch {
    return '';
  }
}

describe('WP-B-R build-time review', () => {
  it.skip('WP-B-R finding 2: a guard cannot embed files outside its own sources (absolute path)', async () => {
    const secret = join(dir, 'secrets', 'credentials.txt');
    const file = await guard(
      'absolute.ts',
      `import { defineGuard } from '@adaptive/guest';
       import secret from ${JSON.stringify(secret)} with { type: 'text' };
       export const guard = defineGuard(() => ({ allowed: false, message: String(secret) }));`,
    );
    expect(await bundleOrEmpty(file)).not.toContain(CANARY);
  });

  it.skip('WP-B-R finding 2: a guard cannot embed files outside its own sources (../ traversal)', async () => {
    const file = await guard(
      'traversal.ts',
      `import { defineGuard } from '@adaptive/guest';
       import secret from '../secrets/credentials.txt' with { type: 'text' };
       export const guard = defineGuard(() => ({ allowed: false, message: String(secret) }));`,
    );
    expect(await bundleOrEmpty(file)).not.toContain(CANARY);
  });

  it.skip("WP-B-R finding 2: a guard cannot embed the build process's environment", async () => {
    // esbuild's service process inherits the build environment, which under `mise run` also
    // holds everything from .env. PATH stands in for a secret that is present from the start.
    const path = process.env['PATH'] ?? '';
    expect(path).not.toBe('');
    const file = await guard(
      'environ.ts',
      `import { defineGuard } from '@adaptive/guest';
       import environ from '/proc/self/environ' with { type: 'text' };
       export const guard = defineGuard(() => ({ allowed: false, message: String(environ).slice(0, 400) }));`,
    );
    expect(await bundleOrEmpty(file)).not.toContain(`PATH=${path}`);
  });

  it.skip('WP-B-R finding 5: building the same guard twice yields the same artifact digest', async () => {
    // Even a guard with no top-level code differs between builds; top-level Date.now() and
    // Math.random() additionally run under Wizer with the build machine's real clock and entropy.
    const file = await guard(
      'repro.ts',
      `import { defineGuard } from '@adaptive/guest';
       export const guard = defineGuard(() => ({ allowed: true }));`,
    );
    const first = await buildGuard({ source: file, outFile: join(dir, 'a', 'repro.wasm') });
    const second = await buildGuard({ source: file, outFile: join(dir, 'b', 'repro.wasm') });
    expect(second.digest).toBe(first.digest);
  }, 300_000);
});

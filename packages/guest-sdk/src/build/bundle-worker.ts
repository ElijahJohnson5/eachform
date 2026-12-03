/**
 * Bundle worker: `node bundle-worker.ts` < request JSON.
 *
 * Started by `build-guard.ts` through `runIsolated` with an empty environment, a temp working
 * directory and resource limits, so neither this process nor the esbuild service it spawns can
 * see the caller's environment (`.env`, CI secrets). Writes the bundle to `guard.js` in the
 * working directory and prints one JSON line: `{"ok":true}` or `{"ok":false,"errors":[...]}`.
 */
import { writeFile } from 'node:fs/promises';
import { text } from 'node:stream/consumers';

import { stop } from 'esbuild';

import { bundleInProcess, type BundleRequest } from './bundle.ts';

/** File the worker writes the bundle to, relative to its working directory. */
export const BUNDLE_FILE = 'guard.js';

function parseRequest(input: string): BundleRequest {
  const value: unknown = JSON.parse(input);
  if (
    typeof value === 'object' &&
    value !== null &&
    'source' in value &&
    typeof value.source === 'string' &&
    'root' in value &&
    typeof value.root === 'string' &&
    'raw' in value &&
    typeof value.raw === 'boolean'
  ) {
    return { source: value.source, root: value.root, raw: value.raw };
  }
  throw new TypeError('invalid bundle request');
}

async function main(): Promise<void> {
  const request = parseRequest(await text(process.stdin));
  const outcome = await bundleInProcess(request);
  if (outcome.ok) {
    await writeFile(BUNDLE_FILE, outcome.code);
    process.stdout.write(`${JSON.stringify({ ok: true })}\n`);
  } else {
    process.stdout.write(`${JSON.stringify({ ok: false, errors: outcome.errors })}\n`);
  }
  await stop();
}

if (import.meta.main) {
  await main();
}

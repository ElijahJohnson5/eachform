/**
 * `node packages/guest-sdk/src/build/cli.ts [--raw] --out-dir <dir> <guard.ts>...`
 *
 * Compiles each guard to `<dir>/<basename>.wasm`. Requires `extism-js` and Binaryen on PATH
 * (run through `mise run guests:build`, or `mise x -- node ...`).
 */
import { availableParallelism } from 'node:os';
import { basename, extname, join } from 'node:path';
import { parseArgs } from 'node:util';

import { buildGuard, type BuildGuardResult } from './build-guard.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    raw: { type: 'boolean', default: false },
    'out-dir': { type: 'string' },
  },
});

const outDir = values['out-dir'];
if (outDir === undefined || positionals.length === 0) {
  console.error('usage: cli.ts [--raw] --out-dir <dir> <guard.ts>...');
  process.exit(2);
}

const queue = [...positionals];
const results: BuildGuardResult[] = [];
const workers = Array.from(
  { length: Math.min(queue.length, availableParallelism(), 4) },
  async () => {
    for (let source = queue.shift(); source !== undefined; source = queue.shift()) {
      const outFile = join(outDir, `${basename(source, extname(source))}.wasm`);
      // oxlint-disable-next-line no-await-in-loop -- bounded worker pool: extism-js is CPU-heavy
      results.push(await buildGuard({ source, outFile, raw: values.raw }));
    }
  },
);
await Promise.all(workers);

for (const result of results.toSorted((a, b) => a.outFile.localeCompare(b.outFile))) {
  process.stdout.write(`${result.digest}  ${result.bytes}  ${result.outFile}\n`);
}

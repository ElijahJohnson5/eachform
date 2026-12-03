/**
 * `node packages/guest-sdk/src/build/cli.ts [--raw] [--root <dir>] --out-dir <dir> <guard.ts>...`
 *
 * Compiles each guard to `<dir>/<basename>.wasm`. `--root` is the feature source root every guard
 * module must stay inside (default: each guard's own directory). Requires `extism-js` and
 * Binaryen on PATH (run through `mise run guests:build`).
 */
import { availableParallelism } from 'node:os';
import { basename, extname, join } from 'node:path';
import { parseArgs } from 'node:util';

import { buildGuard, GuardBuildError, type BuildGuardResult } from './build-guard.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    raw: { type: 'boolean', default: false },
    root: { type: 'string' },
    'out-dir': { type: 'string' },
  },
});

const outDir = values['out-dir'];
if (outDir === undefined || positionals.length === 0) {
  console.error('usage: cli.ts [--raw] [--root <dir>] --out-dir <dir> <guard.ts>...');
  process.exit(2);
}

const queue = [...positionals];
const results: BuildGuardResult[] = [];
const workers = Array.from(
  { length: Math.min(queue.length, availableParallelism(), 4) },
  async () => {
    for (let source = queue.shift(); source !== undefined; source = queue.shift()) {
      const outFile = join(outDir, `${basename(source, extname(source))}.wasm`);
      const options = {
        source,
        outFile,
        raw: values.raw,
        ...(values.root === undefined ? {} : { root: values.root }),
      };
      // oxlint-disable-next-line no-await-in-loop -- bounded worker pool: extism-js is CPU-heavy
      results.push(await buildGuard(options));
    }
  },
);
try {
  await Promise.all(workers);
} catch (error) {
  // Rejected source, failed compiler or bad toolchain: report it plainly, without a stack.
  if (error instanceof GuardBuildError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}

for (const result of results.toSorted((a, b) => a.outFile.localeCompare(b.outFile))) {
  process.stdout.write(`${result.digest}  ${result.bytes}  ${result.outFile}\n`);
}

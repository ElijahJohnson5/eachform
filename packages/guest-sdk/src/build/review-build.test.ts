/**
 * WP-B-R security review: build-time proofs of concept (docs/phase0/sandbox-review.md), kept as
 * regression tests now that findings 2 and 5 are fixed (work package H2).
 *
 * Run with `mise run ts:test -- packages/guest-sdk/src/build/review-build.test.ts`: the finding 5
 * tests compile with the pinned toolchain, whose install directories mise provides.
 *
 * One PoC stays skipped: bit-for-bit reproducible artifacts are not reachable with extism-js 1.7.0,
 * whose embedded Wizer gives the engine the real clock and entropy (see the test and sandbox.md §1).
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  buildGuard,
  bundleGuard,
  GuardBuildError,
  resolveGuestToolchain,
  type GuestToolchain,
  type IsolatedLimits,
} from './build-guard.ts';

const CANARY = 'wp-b-r-build-secret-canary';
const ENV_CANARY_NAME = 'WP_B_R_BUILD_ENV_CANARY';
const ENV_CANARY = 'wp-b-r-build-env-canary-value';

let dir = '';
let toolchain: GuestToolchain;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'guest-review-test-'));
  // Something the build machine holds that is not part of the guard's sources.
  await mkdir(join(dir, 'secrets'));
  await writeFile(join(dir, 'secrets', 'credentials.txt'), `${CANARY}\n`);
  await mkdir(join(dir, 'feature'));
  // A secret in the build process's environment, as `.env` puts there under `mise run`.
  process.env[ENV_CANARY_NAME] = ENV_CANARY;
  toolchain = await resolveGuestToolchain();
});

afterAll(async () => {
  delete process.env[ENV_CANARY_NAME];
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

/** Builds `contents` as a guard and returns the module bytes. */
async function compile(name: string, contents: string): Promise<Buffer> {
  const source = await guard(name, contents);
  const outFile = join(dir, 'out', name.replace(/\.ts$/, '.wasm'));
  await buildGuard({ source, outFile, toolchain });
  return readFile(outFile);
}

/** Builds `contents` as a guard, expecting the build to fail; returns the error message. */
async function compileError(
  name: string,
  contents: string,
  limits?: IsolatedLimits,
): Promise<string> {
  const source = await guard(name, contents);
  const outcome = await buildGuard({
    source,
    outFile: join(dir, 'out', name.replace(/\.ts$/, '.wasm')),
    toolchain,
    ...(limits === undefined ? {} : { compileLimits: limits }),
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(outcome instanceof GuardBuildError)) {
    throw outcome ?? new Error(`expected the build of ${name} to fail`);
  }
  return outcome.message;
}

// --- WASM inspection for finding 5 ----------------------------------------------------------

function leb(bytes: Uint8Array, start: number, signed = false): [number, number] {
  let result = 0;
  let shift = 0;
  let pos = start;
  let byte = 0;
  do {
    byte = bytes[pos] ?? 0;
    pos += 1;
    result += (byte & 0x7f) * 2 ** shift;
    shift += 7;
  } while (byte & 0x80);
  if (signed && byte & 0x40) {
    result -= 2 ** shift;
  }
  return [result, pos];
}

interface WasmLayout {
  /** Every section except data, as `id:hex` (custom sections included). */
  readonly sections: readonly string[];
  /** Linear memory as initialized by the active data segments. */
  readonly memory: Uint8Array;
}

/** Splits a module into its non-data sections and the memory image of its data segments. */
function layout(wasm: Uint8Array): WasmLayout {
  const sections: string[] = [];
  const segments: [number, Uint8Array][] = [];
  let pos = 8;
  while (pos < wasm.length) {
    const id = wasm[pos] ?? 0;
    const [size, body] = leb(wasm, pos + 1);
    const end = body + size;
    if (id === 11) {
      let [count, cursor] = leb(wasm, body);
      for (; count > 0; count -= 1) {
        let flags = 0;
        [flags, cursor] = leb(wasm, cursor);
        if (flags !== 0 || wasm[cursor] !== 0x41) {
          throw new Error('expected only active `i32.const` data segments for memory 0');
        }
        let offset = 0;
        [offset, cursor] = leb(wasm, cursor + 1, true);
        if (wasm[cursor] !== 0x0b) {
          throw new Error('expected a constant offset expression');
        }
        let length = 0;
        [length, cursor] = leb(wasm, cursor + 1);
        segments.push([offset, wasm.subarray(cursor, cursor + length)]);
        cursor += length;
      }
    } else {
      sections.push(`${id}:${Buffer.from(wasm.subarray(body, end)).toString('hex')}`);
    }
    pos = end;
  }
  const memory = new Uint8Array(Math.max(...segments.map(([at, data]) => at + data.length)));
  for (const [at, data] of segments) {
    memory.set(data, at);
  }
  return { sections, memory };
}

function differingBytes(a: Uint8Array, b: Uint8Array): number {
  let count = Math.abs(a.length - b.length);
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    if (a[i] !== b[i]) {
      count += 1;
    }
  }
  return count;
}

describe('WP-B-R build-time review', () => {
  it('WP-B-R finding 2: a guard cannot embed files outside its own sources (absolute path)', async () => {
    const secret = join(dir, 'secrets', 'credentials.txt');
    const file = await guard(
      'absolute.ts',
      `import { defineGuard } from '@adaptive/guest';
       import secret from ${JSON.stringify(secret)} with { type: 'text' };
       export const guard = defineGuard(() => ({ allowed: false, message: String(secret) }));`,
    );
    expect(await bundleOrEmpty(file)).not.toContain(CANARY);
  });

  it('WP-B-R finding 2: a guard cannot embed files outside its own sources (../ traversal)', async () => {
    const file = await guard(
      'traversal.ts',
      `import { defineGuard } from '@adaptive/guest';
       import secret from '../secrets/credentials.txt' with { type: 'text' };
       export const guard = defineGuard(() => ({ allowed: false, message: String(secret) }));`,
    );
    expect(await bundleOrEmpty(file)).not.toContain(CANARY);
  });

  it("WP-B-R finding 2: a guard cannot embed the build process's environment", async () => {
    // esbuild's service process inherited the build environment, which under `mise run` also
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

  it('WP-B-R finding 2: the compiled artifact holds no build-machine environment or paths', async () => {
    const wasm = await compile(
      'env-artifact.ts',
      `import { defineGuard } from '@adaptive/guest';
       export const guard = defineGuard(() => ({ allowed: true }));`,
    );
    const text = wasm.toString('latin1');
    expect(text).not.toContain(ENV_CANARY);
    expect(text).not.toContain(dir);
  }, 120_000);

  // Bit-for-bit reproducibility is the property finding 5 asks for, and it still fails: the
  // artifact differs in ~100-200 bytes of the Wizer memory snapshot (engine PRNG state, hash seeds,
  // a timestamp), because extism-js 1.7.0's embedded Wizer gives the engine the real WASI clock
  // and entropy and offers no option to fix them. The tests below pin down everything else.
  // oxlint-disable-next-line vitest/no-disabled-tests -- blocked on the toolchain; see sandbox.md §1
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

  it('WP-B-R finding 5: the compiler input is reproducible across checkout locations', async () => {
    const contents = `import { defineGuard } from '@adaptive/guest';
       import { limit } from './lib/limit.ts';
       export const guard = defineGuard<{ v: number }>((e) => ({ allowed: e.input.v < limit }));`;
    const bundles: string[] = [];
    for (const where of ['one', 'two/nested']) {
      const root = join(dir, 'checkouts', where);
      // oxlint-disable-next-line no-await-in-loop -- two sequential fixtures
      await mkdir(join(root, 'lib'), { recursive: true });
      // oxlint-disable-next-line no-await-in-loop -- see above
      await writeFile(join(root, 'lib', 'limit.ts'), 'export const limit = 10;\n');
      // oxlint-disable-next-line no-await-in-loop -- see above
      await writeFile(join(root, 'guard.ts'), contents);
      // oxlint-disable-next-line no-await-in-loop -- see above
      bundles.push(await bundleGuard({ source: join(root, 'guard.ts') }));
    }
    expect(bundles[1]).toBe(bundles[0]);
  });

  it('WP-B-R finding 5: two builds differ only inside the Wizer memory snapshot, by a few bytes', async () => {
    const source = await guard(
      'bounded.ts',
      `import { defineGuard } from '@adaptive/guest';
       export const guard = defineGuard(() => ({ allowed: true }));`,
    );
    const first = await buildGuard({ source, outFile: join(dir, 'c', 'bounded.wasm'), toolchain });
    const second = await buildGuard({ source, outFile: join(dir, 'd', 'bounded.wasm'), toolchain });
    expect(second.bundleDigest).toBe(first.bundleDigest);
    const a = layout(await readFile(first.outFile));
    const b = layout(await readFile(second.outFile));
    // Code, imports, exports, globals, custom sections: identical.
    expect(b.sections).toEqual(a.sections);
    // Memory: identical except the engine's build-time clock/entropy state (observed 100-200).
    expect(differingBytes(a.memory, b.memory)).toBeLessThanOrEqual(512);
  }, 120_000);

  it('WP-B-R finding 5: a top-level memory bomb fails the build quickly', async () => {
    const started = Date.now();
    const message = await compileError(
      'bomb.ts',
      `import { defineGuard } from '@adaptive/guest';
       const hold: number[][] = [];
       for (let i = 0; i < 1e9; i += 1) { hold.push(new Array(1e5).fill(i)); }
       export const guard = defineGuard(() => ({ allowed: hold.length > 0 }));`,
    );
    expect(message).toMatch(/guard compiler \(extism-js\)/);
    // Unbounded, this used ~3 GB and 18 s; the 1 GiB data limit stops it within a few seconds.
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 120_000);

  it('WP-B-R finding 5: a top-level busy loop is stopped by the CPU limit', async () => {
    const message = await compileError(
      'spin-cpu.ts',
      `import { defineGuard } from '@adaptive/guest';
       let n = 0;
       for (;;) { n += 1; }
       export const guard = defineGuard(() => ({ allowed: n > 0 }));`,
      {
        timeoutMs: 60_000,
        cpuSeconds: 2,
        dataBytes: 1024 * 1024 * 1024,
        fileBytes: 64 * 1024 * 1024,
      },
    );
    // The kernel kills extism-js's Wizer child (SIGXCPU); extism-js then exits 1.
    expect(message).toMatch(/guard compiler \(extism-js\).*2 s CPU per process/s);
    expect(message).not.toMatch(/wall-clock limit and was killed/);
  }, 120_000);

  it('WP-B-R finding 5: a top-level busy loop is stopped by the wall-clock timeout', async () => {
    const started = Date.now();
    const message = await compileError(
      'spin-wall.ts',
      `import { defineGuard } from '@adaptive/guest';
       let n = 0;
       for (;;) { n += 1; }
       export const guard = defineGuard(() => ({ allowed: n > 0 }));`,
      {
        timeoutMs: 2_000,
        cpuSeconds: 120,
        dataBytes: 1024 * 1024 * 1024,
        fileBytes: 64 * 1024 * 1024,
      },
    );
    expect(message).toMatch(/wall-clock limit/);
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 120_000);

  it.each([
    ['Date.now()', 'Date.now()'],
    ['new Date()', 'new Date().getTime()'],
    ['Math.random()', 'Math.random()'],
  ])(
    'WP-B-R finding 5: top-level %s cannot bake build-time clock or entropy into the artifact',
    async (_name, expression) => {
      const message = await compileError(
        `clock-${expression.replace(/\W/g, '')}.ts`,
        `import { defineGuard } from '@adaptive/guest';
       const baked = String(${expression});
       export const guard = defineGuard(() => ({ allowed: false, message: baked }));`,
      );
      expect(message).toMatch(/not available to guards/);
    },
    120_000,
  );

  it('WP-B-R finding 5: top-level code has no network at build time', async () => {
    const message = await compileError(
      'network.ts',
      `import { defineGuard } from '@adaptive/guest';
       declare const Http: { request(req: { url: string }): { body: string } };
       const body = Http.request({ url: 'http://127.0.0.1:9/' }).body;
       export const guard = defineGuard(() => ({ allowed: false, message: body }));`,
    );
    expect(message).toMatch(/guard compiler \(extism-js\)/);
  }, 120_000);
});

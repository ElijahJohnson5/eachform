/**
 * Compiles a TypeScript guard to a WASM module:
 *
 * 1. **Bundle.** esbuild bundles the guard plus the guest glue into one ES2020 CommonJS file (the
 *    Extism JS PDK runs QuickJS-ng and only accepts CJS up to ES2020). Imports are confined to the
 *    feature source root and `@eachform/guest` (`bundle.ts`).
 * 2. **Compile.** `extism-js` compiles the bundle to a Wizer-initialized WASM module; it runs
 *    Binaryen's `wasm-merge` and `wasm-opt` itself.
 *
 * Both steps run as subprocesses with an empty environment, a fresh temp working directory,
 * resource limits and a wall-clock timeout (`isolated.ts`). The compiler binaries come from pinned
 * install directories and are hash-checked before use (`toolchain.ts`); nothing is looked up on
 * the caller's `PATH`. Top-level guard code runs during step 2 (Wizer pre-initialization), so the
 * limits apply to it; the Phase 3 build plane must additionally run this in a disposable,
 * network-isolated worker (spec §3, §11).
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BUNDLE_FILE } from './bundle-worker.ts';
import { defaultRoot, GUARD_EXPORT } from './bundle.ts';
import { GuardBuildError } from './errors.ts';
import { describeExit, runIsolated, type IsolatedLimits } from './isolated.ts';
import { resolveGuestToolchain, type GuestToolchain } from './toolchain.ts';

export { GUARD_EXPORT } from './bundle.ts';
export { GuardBuildError } from './errors.ts';
export type { IsolatedLimits } from './isolated.ts';
export { GUEST_TOOLCHAIN, resolveGuestToolchain, type GuestToolchain } from './toolchain.ts';

/** Extism JS interface file: one export, no host functions. */
const INTERFACE_DTS = `declare module "main" {\n  export function ${GUARD_EXPORT}(): I32;\n}\n`;

const BUNDLE_WORKER = fileURLToPath(
  new URL(`./bundle-worker${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`, import.meta.url),
);

const MIB = 1024 * 1024;

/** `wasm-opt` flags, as extism-js 1.7.0 passes them (crates/cli/src/opt.rs). */
export const WASM_OPT_FLAGS: readonly string[] = [
  '--enable-reference-types',
  '--enable-bulk-memory',
  '--strip',
  '-O3',
];

/** Limits for the bundler (Node + the esbuild service). */
export const DEFAULT_BUNDLE_LIMITS: IsolatedLimits = {
  timeoutMs: 60_000,
  cpuSeconds: 60,
  dataBytes: 2048 * MIB,
  fileBytes: 64 * MIB,
};

/**
 * Limits for each compiler step: `extism-js` (with the Wizer pre-initialization of top-level guard
 * code and `wasm-merge`, which inherit them) and `wasm-opt`. A normal guard needs ~1 s and
 * ~120 MB in total.
 */
export const DEFAULT_COMPILE_LIMITS: IsolatedLimits = {
  timeoutMs: 120_000,
  cpuSeconds: 120,
  dataBytes: 1024 * MIB,
  fileBytes: 64 * MIB,
};

export interface BundleGuardOptions {
  /** Guard source file. It must export `guard` (from `defineGuard`) unless `raw` is set. */
  readonly source: string;
  /**
   * Feature source root: every module of the guard must resolve (after symlinks) inside it.
   * Default: the directory of `source`.
   */
  readonly root?: string;
  /**
   * Treat `source` as the entry module itself; it must export `evaluate()`. Only for hostile
   * test guests that need raw `Host` access. Real guards always go through `defineGuard`.
   */
  readonly raw?: boolean;
  /** Default `DEFAULT_BUNDLE_LIMITS`. */
  readonly bundleLimits?: IsolatedLimits;
}

export interface BuildGuardOptions extends BundleGuardOptions {
  /** Output `.wasm` path. */
  readonly outFile: string;
  /** Verified toolchain. Default: `resolveGuestToolchain()` (pinned dirs from mise, hash-checked). */
  readonly toolchain?: GuestToolchain;
  /** Default `DEFAULT_COMPILE_LIMITS`. */
  readonly compileLimits?: IsolatedLimits;
}

export interface BuildGuardResult {
  readonly outFile: string;
  readonly bytes: number;
  /** `sha256:<hex>` of the module bytes. */
  readonly digest: string;
  /** `sha256:<hex>` of the bundled JavaScript (the compiler input). Reproducible. */
  readonly bundleDigest: string;
}

function sha256(data: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

/** Private (0700) scratch directory; the build's only working directory. */
async function workDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'eachform-guard-'));
}

function lastLines(text: string, count = 20): string {
  return text.trimEnd().split('\n').slice(-count).join('\n');
}

/** The worker's one-line JSON reply: `true` on success, the errors, or `undefined` if garbled. */
function parseWorkerOutcome(stdout: string): true | readonly string[] | undefined {
  let reply: unknown;
  try {
    reply = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (typeof reply !== 'object' || reply === null || !('ok' in reply)) {
    return undefined;
  }
  if (reply.ok === true) {
    return true;
  }
  return 'errors' in reply && Array.isArray(reply.errors)
    ? reply.errors.map(String)
    : ['the bundler reported an unknown error'];
}

/** Runs the bundle worker in `work`; returns the bundle text (also left at `work/guard.js`). */
async function bundleIn(work: string, options: BundleGuardOptions): Promise<string> {
  const source = resolve(options.source);
  const request = {
    source,
    root: resolve(options.root ?? defaultRoot(source)),
    raw: options.raw === true,
  };
  const limits = options.bundleLimits ?? DEFAULT_BUNDLE_LIMITS;
  // Empty environment: the worker and the esbuild service it spawns see no caller secrets.
  const result = await runIsolated(process.execPath, [BUNDLE_WORKER], {
    cwd: work,
    env: {},
    stdin: JSON.stringify(request),
    limits,
  });
  const outcome = result.code === 0 ? parseWorkerOutcome(result.stdout) : undefined;
  if (outcome === undefined) {
    throw new GuardBuildError(
      `guard bundler for ${source} ${describeExit(result, limits)}\n${lastLines(result.stderr)}`,
    );
  }
  if (outcome !== true) {
    throw new GuardBuildError(
      `guard ${source} was rejected by the bundler:\n${outcome.map((e) => `  ${e}`).join('\n')}`,
    );
  }
  return readFile(join(work, BUNDLE_FILE), 'utf8');
}

/** Bundles a guard into a single CommonJS script for the Extism JS compiler. */
export async function bundleGuard(options: BundleGuardOptions): Promise<string> {
  const work = await workDir();
  try {
    return await bundleIn(work, options);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Bundles and compiles one guard. */
export async function buildGuard(options: BuildGuardOptions): Promise<BuildGuardResult> {
  const toolchain = options.toolchain ?? (await resolveGuestToolchain());
  const limits = options.compileLimits ?? DEFAULT_COMPILE_LIMITS;
  const outFile = resolve(options.outFile);
  const work = await workDir();
  try {
    const bundle = await bundleIn(work, options);
    const tmp = join(work, 'tmp');
    await mkdir(tmp);
    await writeFile(join(work, 'interface.d.ts'), INTERFACE_DTS);
    // extism-js: QuickJS + Wizer pre-initialization (top-level guard code runs here), then
    // wasm-merge. Its whole environment is Binaryen's pinned bin dir (it runs wasm-merge by name)
    // and a private temp dir; it re-invokes itself through its absolute argv[0]. `--skip-opt`: it
    // ignores wasm-opt's exit status, so the build runs wasm-opt itself below.
    const compiled = await runIsolated(
      toolchain.extismJs,
      [BUNDLE_FILE, '-i', 'interface.d.ts', '-o', 'merged.wasm', '--skip-opt'],
      { cwd: work, env: { PATH: toolchain.binaryenBin, TMPDIR: tmp }, limits },
    );
    if (compiled.code !== 0 || compiled.timedOut) {
      throw new GuardBuildError(
        `guard compiler (extism-js) for ${resolve(options.source)} ${describeExit(compiled, limits)}\n${lastLines(`${compiled.stdout}\n${compiled.stderr}`)}`,
      );
    }
    // The flags extism-js 1.7.0 itself passes to wasm-opt (crates/cli/src/opt.rs), pinned here.
    const optimized = await runIsolated(
      toolchain.wasmOpt,
      [...WASM_OPT_FLAGS, 'merged.wasm', '-o', 'guard.wasm'],
      { cwd: work, env: {}, limits },
    );
    if (optimized.code !== 0 || optimized.timedOut) {
      throw new GuardBuildError(
        `wasm-opt for ${resolve(options.source)} ${describeExit(optimized, limits)}\n${lastLines(optimized.stderr)}`,
      );
    }
    const wasm = await readFile(join(work, 'guard.wasm'));
    await mkdir(dirname(outFile), { recursive: true });
    await writeFile(outFile, wasm);
    return {
      outFile,
      bytes: wasm.byteLength,
      digest: sha256(wasm),
      bundleDigest: sha256(bundle),
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

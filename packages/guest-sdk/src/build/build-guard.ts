/**
 * Compiles a TypeScript guard to a WASM module:
 *
 * 1. esbuild bundles the guard plus the guest glue into one ES2020 CommonJS file (the Extism JS
 *    PDK runs QuickJS-ng and only accepts CJS up to ES2020). Imports are confined to the feature
 *    source root and `@adaptive/guest` (`bundle.ts`).
 * 2. `extism-js` compiles that bundle to a Wizer-initialized WASM module; it runs Binaryen's
 *    `wasm-merge` and `wasm-opt` by name.
 *
 * The compiler binaries come from pinned install directories and are hash-checked before use
 * (`toolchain.ts`); nothing is looked up on the caller's `PATH`.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { bundleInProcess, defaultRoot, GUARD_EXPORT } from './bundle.ts';
import { GuardBuildError } from './errors.ts';
import { resolveGuestToolchain, type GuestToolchain } from './toolchain.ts';

export { GUARD_EXPORT } from './bundle.ts';
export { GuardBuildError } from './errors.ts';
export { GUEST_TOOLCHAIN, resolveGuestToolchain, type GuestToolchain } from './toolchain.ts';

const execFileAsync = promisify(execFile);

/** Extism JS interface file: one export, no host functions. */
const INTERFACE_DTS = `declare module "main" {\n  export function ${GUARD_EXPORT}(): I32;\n}\n`;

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
}

export interface BuildGuardOptions extends BundleGuardOptions {
  /** Output `.wasm` path. */
  readonly outFile: string;
  /** Verified toolchain. Default: `resolveGuestToolchain()` (pinned dirs from mise, hash-checked). */
  readonly toolchain?: GuestToolchain;
}

export interface BuildGuardResult {
  readonly outFile: string;
  readonly bytes: number;
  /** `sha256:<hex>` of the module bytes. */
  readonly digest: string;
}

/** Bundles a guard into a single CommonJS script for the Extism JS compiler. */
export async function bundleGuard(options: BundleGuardOptions): Promise<string> {
  const source = resolve(options.source);
  const outcome = await bundleInProcess({
    source,
    root: resolve(options.root ?? defaultRoot(source)),
    raw: options.raw === true,
  });
  if (!outcome.ok) {
    throw new GuardBuildError(
      `guard ${source} was rejected by the bundler:\n${outcome.errors.map((e) => `  ${e}`).join('\n')}`,
    );
  }
  return outcome.code;
}
/** Bundles and compiles one guard. */
export async function buildGuard(options: BuildGuardOptions): Promise<BuildGuardResult> {
  const toolchain = options.toolchain ?? (await resolveGuestToolchain());
  const bundle = await bundleGuard(options);
  const outFile = resolve(options.outFile);
  const work = await mkdtemp(join(tmpdir(), 'adaptive-guard-'));
  try {
    const jsFile = join(work, `${basename(outFile, '.wasm')}.js`);
    const dtsFile = join(work, 'interface.d.ts');
    await writeFile(jsFile, bundle);
    await writeFile(dtsFile, INTERFACE_DTS);
    await mkdir(dirname(outFile), { recursive: true });
    // Absolute path, and Binaryen's pinned bin dir as the compiler's only PATH: extism-js runs
    // wasm-merge and wasm-opt by name and re-invokes itself through its absolute argv[0].
    await execFileAsync(toolchain.extismJs, [jsFile, '-i', dtsFile, '-o', outFile], {
      cwd: work,
      env: { PATH: toolchain.binaryenBin },
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  const wasm = await readFile(outFile);
  const digest = `sha256:${createHash('sha256').update(wasm).digest('hex')}`;
  return { outFile, bytes: wasm.byteLength, digest };
}

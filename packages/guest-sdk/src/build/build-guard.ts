/**
 * Compiles a TypeScript guard to a WASM module:
 *
 * 1. esbuild bundles the guard plus the guest glue into one ES2020 CommonJS file
 *    (the Extism JS PDK runs QuickJS-ng and only accepts CJS up to ES2020).
 * 2. `extism-js` (pinned in mise.toml) compiles that bundle to a Wizer-initialized WASM module.
 *
 * The toolchain is fixed: guards may only import `@adaptive/guest` and their own relative files.
 * Node built-ins and bare npm imports are rejected at bundle time.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { build, type Plugin } from 'esbuild';

const execFileAsync = promisify(execFile);

/** Name of the single export the host calls. */
export const GUARD_EXPORT = 'evaluate';

/** Extism JS interface file: one export, no host functions. */
const INTERFACE_DTS = `declare module "main" {\n  export function ${GUARD_EXPORT}(): I32;\n}\n`;

const GUEST_ENTRY = fileURLToPath(new URL('../guest-entry.ts', import.meta.url));
const GUEST_SDK_GUEST = fileURLToPath(new URL('../guest.ts', import.meta.url));

export interface BuildGuardOptions {
  /** Guard source file. It must export `guard` (from `defineGuard`) unless `raw` is set. */
  readonly source: string;
  /** Output `.wasm` path. */
  readonly outFile: string;
  /**
   * Treat `source` as the entry module itself; it must export `evaluate()`. Only for hostile
   * test guests that need raw `Host` access. Real guards always go through `defineGuard`.
   */
  readonly raw?: boolean;
  /** Compiler binary. Defaults to `extism-js` on PATH (provided by mise). */
  readonly compiler?: string;
}

export interface BuildGuardResult {
  readonly outFile: string;
  readonly bytes: number;
  /** `sha256:<hex>` of the module bytes. */
  readonly digest: string;
}

/** Restricts what a guard bundle may import. */
const restrictImports: Plugin = {
  name: 'adaptive-guest-imports',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /.*/ }, (args) => {
      if (args.kind === 'entry-point') {
        return undefined;
      }
      // Resolved explicitly: bare specifiers never go through node_modules (or a stray Yarn
      // Plug'n'Play manifest in a parent directory, which esbuild would otherwise honour).
      if (args.path === '@adaptive/guest') {
        return { path: GUEST_SDK_GUEST };
      }
      if (args.path.startsWith('.') || args.path.startsWith('/')) {
        return undefined;
      }
      return {
        errors: [
          {
            text: `guard imports are restricted to "@adaptive/guest" and relative files, got "${args.path}"`,
          },
        ],
      };
    });
  },
};

/** Bundles a guard into a single CommonJS script for the Extism JS compiler. */
export async function bundleGuard(
  options: Pick<BuildGuardOptions, 'source' | 'raw'>,
): Promise<string> {
  const source = resolve(options.source);
  const entry =
    options.raw === true
      ? { entryPoints: [source] }
      : {
          stdin: {
            contents: [
              `import { guard } from ${JSON.stringify(source)};`,
              `import { runGuard } from ${JSON.stringify(GUEST_ENTRY)};`,
              `export function ${GUARD_EXPORT}() { runGuard(guard); }`,
            ].join('\n'),
            resolveDir: dirname(source),
            sourcefile: 'adaptive-guard-entry.js',
            loader: 'js' as const,
          },
        };
  const result = await build({
    ...entry,
    bundle: true,
    write: false,
    format: 'cjs',
    target: 'es2020',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    conditions: ['@adaptive/source'],
    legalComments: 'none',
    logLevel: 'silent',
    plugins: [restrictImports],
  });
  const [output] = result.outputFiles;
  if (output === undefined) {
    throw new Error(`esbuild produced no output for ${source}`);
  }
  return output.text;
}

/** Bundles and compiles one guard. */
export async function buildGuard(options: BuildGuardOptions): Promise<BuildGuardResult> {
  const bundle = await bundleGuard(options);
  const outFile = resolve(options.outFile);
  const work = await mkdtemp(join(tmpdir(), 'adaptive-guard-'));
  try {
    const jsFile = join(work, `${basename(outFile, '.wasm')}.js`);
    const dtsFile = join(work, 'interface.d.ts');
    await writeFile(jsFile, bundle);
    await writeFile(dtsFile, INTERFACE_DTS);
    await mkdir(dirname(outFile), { recursive: true });
    await execFileAsync(options.compiler ?? 'extism-js', [jsFile, '-i', dtsFile, '-o', outFile], {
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

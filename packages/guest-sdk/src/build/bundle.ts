/**
 * The guard bundler proper. It runs inside the isolated bundle worker (`bundle-worker.ts`), never
 * in the caller's process: see `build-guard.ts`.
 *
 * Import confinement (security review finding 2). A guard may import only:
 *
 * - `@eachform/guest`, mapped to this package's guest-side files (an allow-list); and
 * - relative `.ts` / `.js` files inside the feature's source root, after resolving symlinks.
 *
 * Everything else is a build error: absolute paths, `..` escapes, symlinks that leave the root,
 * URL-like specifiers (`node:`, `data:`, `file:`), bare packages, other extensions (JSON, text,
 * binary), import attributes (`with { ... }`), `require` and dynamic `import()`.
 *
 * esbuild never touches the filesystem itself: every module lives in a plugin namespace and is
 * read by `onLoad` below after the checks, with an explicit `ts`/`js` loader. Module ids are
 * paths relative to the source root, so the bundle does not depend on where the checkout lives.
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, parse, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build, type BuildFailure, type Message, type OnResolveResult, type Plugin } from 'esbuild';

/** Name of the single export the host calls. */
export const GUARD_EXPORT = 'evaluate';
/** The only package specifier a guard may import. */
export const GUEST_SDK_SPECIFIER = '@eachform/guest';
/** Extensions a guard source file may have. */
export const ALLOWED_SOURCE_EXTENSIONS: readonly string[] = ['.ts', '.js'];
/** Largest single source file the bundler reads. */
export const MAX_SOURCE_FILE_BYTES: number = 1024 * 1024;

export interface BundleRequest {
  /** Absolute path of the guard source file. */
  readonly source: string;
  /** Absolute path of the feature source root; every guard module must resolve inside it. */
  readonly root: string;
  /** Treat `source` as the entry module itself (it exports `evaluate`). Test guests only. */
  readonly raw: boolean;
}

// Protocol identity, not a missed rename: esbuild writes these namespaces into the guard bundle
// (`// adaptive-feature:hooks/a.ts`), so renaming them would change every artifact digest.
const NS_ENTRY = 'adaptive-entry';
const NS_FEATURE = 'adaptive-feature';
const NS_SDK = 'adaptive-guest';

const ENTRY_ID = 'eachform:entry';
const PRELUDE_ID = 'eachform:prelude';
const SOURCE_ID = 'eachform:source';
const GUEST_ENTRY_ID = 'eachform:guest-entry';

/** This package's `src/` directory and the guest-side files a bundle may contain. */
const SDK_DIR = fileURLToPath(new URL('../', import.meta.url));
const SDK_EXT = extname(fileURLToPath(import.meta.url));
const SDK_FILES: ReadonlySet<string> = new Set(
  ['guest', 'guard', 'result', 'guest-entry'].map((name) => `${name}${SDK_EXT}`),
);

/**
 * Runs before any guard module. Top-level guard code runs at build time inside Wizer, where the
 * WASI clock and entropy are real (finding 5), and the snapshot would bake the values into the
 * artifact. Guards must not use clock or randomness at all (CLAUDE.md), so the JS entry points are
 * replaced with throwing stubs for build time and run time alike. Defense in depth only: the
 * engine's own seeds are not affected, and the runtime host denies the WASI clock/random anyway.
 */
const PRELUDE = `
const unavailable = (name) => function () {
  throw new Error(name + ' is not available to guards (no clock or randomness)');
};
Math.random = unavailable('Math.random');
const RealDate = Date;
const GuardDate = function Date(...args) {
  if (new.target === undefined || args.length === 0) {
    throw new Error('the current date is not available to guards (no clock or randomness)');
  }
  return Reflect.construct(RealDate, args, new.target);
};
GuardDate.prototype = RealDate.prototype;
GuardDate.UTC = RealDate.UTC;
GuardDate.parse = RealDate.parse;
GuardDate.now = unavailable('Date.now');
Object.defineProperty(RealDate.prototype, 'constructor', { value: GuardDate });
globalThis.Date = GuardDate;
if (typeof performance === 'object' && performance !== null) {
  performance.now = unavailable('performance.now');
}
if (typeof crypto === 'object' && crypto !== null) {
  crypto.getRandomValues = unavailable('crypto.getRandomValues');
  crypto.randomUUID = unavailable('crypto.randomUUID');
}
`;

function entryContents(raw: boolean): string {
  if (raw) {
    return `export * from ${JSON.stringify(SOURCE_ID)};\n`;
  }
  return [
    `import ${JSON.stringify(PRELUDE_ID)};`,
    `import { guard } from ${JSON.stringify(SOURCE_ID)};`,
    `import { runGuard } from ${JSON.stringify(GUEST_ENTRY_ID)};`,
    `export function ${GUARD_EXPORT}() { runGuard(guard); }`,
    '',
  ].join('\n');
}

const RULE = `guards may only import "${GUEST_SDK_SPECIFIER}" and relative ${ALLOWED_SOURCE_EXTENSIONS.join('/')} files inside the feature source root`;

class ImportRejected extends Error {}

function reject(text: string): OnResolveResult {
  return { errors: [{ text }] };
}

function isInside(rootReal: string, candidate: string): boolean {
  const rel = relative(rootReal, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Resolves a root-relative module id to a real file inside the root and returns its id relative
 * to the real root (POSIX separators). Throws `ImportRejected` with the reason otherwise.
 */
async function checkRootFile(rootReal: string, rel: string, shown: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(join(rootReal, rel));
  } catch {
    throw new ImportRejected(`cannot find "${shown}" in the feature source root`);
  }
  if (!isInside(rootReal, real)) {
    throw new ImportRejected(
      `"${shown}" resolves outside the feature source root (symlink?); ${RULE}`,
    );
  }
  if (!ALLOWED_SOURCE_EXTENSIONS.includes(extname(real))) {
    throw new ImportRejected(
      `"${shown}" resolves to a ${extname(real) || 'extension-less'} file; ${RULE}`,
    );
  }
  const info = await stat(real);
  if (!info.isFile()) {
    throw new ImportRejected(`"${shown}" is not a regular file`);
  }
  if (info.size > MAX_SOURCE_FILE_BYTES) {
    throw new ImportRejected(
      `"${shown}" is ${info.size} bytes; guard source files are limited to ${MAX_SOURCE_FILE_BYTES}`,
    );
  }
  return relative(rootReal, real).split(sep).join('/');
}

/** Why a non-relative specifier is not allowed, as a build error. */
function nonRelativeReason(specifier: string): string {
  if (specifier.startsWith('/')) {
    return `absolute import "${specifier}" is not allowed; ${RULE}`;
  }
  if (/^[a-z][\d+.a-z-]*:/i.test(specifier)) {
    return `URL or built-in import "${specifier}" is not allowed; ${RULE}`;
  }
  return `package import "${specifier}" is not allowed; ${RULE}`;
}

/** Resolves `specifier` imported from the feature module `importer` (a root-relative id). */
async function resolveFeatureImport(
  rootReal: string,
  importer: string,
  specifier: string,
): Promise<string> {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    throw new ImportRejected(nonRelativeReason(specifier));
  }
  if (/[\0#?\\]/.test(specifier)) {
    throw new ImportRejected(`import "${specifier}" contains a character that is not allowed`);
  }
  if (!ALLOWED_SOURCE_EXTENSIONS.includes(posix.extname(specifier))) {
    throw new ImportRejected(
      `import "${specifier}" must name a ${ALLOWED_SOURCE_EXTENSIONS.join(' or ')} file with its extension; ${RULE}`,
    );
  }
  const rel = posix.normalize(posix.join(posix.dirname(importer), specifier));
  if (rel === '..' || rel.startsWith('../')) {
    throw new ImportRejected(`import "${specifier}" escapes the feature source root; ${RULE}`);
  }
  return checkRootFile(rootReal, rel, specifier);
}

/** Resolves a relative import between the SDK's own guest-side files. */
function resolveSdkImport(importer: string, specifier: string): string {
  const target = posix.normalize(posix.join(posix.dirname(importer), specifier));
  if (!specifier.startsWith('./') || !SDK_FILES.has(target)) {
    throw new ImportRejected(
      `the guest SDK imports "${specifier}", which is not one of its guest-side files`,
    );
  }
  return target;
}

function kindReason(kind: string, specifier: string): string {
  switch (kind) {
    case 'dynamic-import':
      return `dynamic import("${specifier}") is not allowed; use a static import`;
    case 'require-call':
    case 'require-resolve':
      return `require("${specifier}") is not allowed; use a static import`;
    default:
      return `${kind} "${specifier}" is not allowed in guards`;
  }
}

/** The esbuild plugin that owns all resolution and loading for one guard bundle. */
export function confineGuardImports(request: BundleRequest, rootReal: string): Plugin {
  return {
    name: 'eachform-guard-imports',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /.*/ }, async (args) => {
        if (args.kind === 'entry-point') {
          return args.path === ENTRY_ID
            ? { path: 'entry.js', namespace: NS_ENTRY }
            : reject(`unexpected entry point "${args.path}"`);
        }
        if (Object.keys(args.with).length > 0) {
          return reject(
            `import attributes are not allowed ("${args.path}" with ${JSON.stringify(args.with)}); ${RULE}`,
          );
        }
        if (args.kind !== 'import-statement') {
          return reject(kindReason(args.kind, args.path));
        }
        try {
          if (args.namespace === NS_ENTRY) {
            switch (args.path) {
              case PRELUDE_ID:
                return { path: 'prelude.js', namespace: NS_ENTRY };
              case GUEST_ENTRY_ID:
                return { path: `guest-entry${SDK_EXT}`, namespace: NS_SDK };
              case SOURCE_ID: {
                const real = await realpath(request.source).catch(() => {
                  throw new ImportRejected(`cannot find guard source "${request.source}"`);
                });
                if (!isInside(rootReal, real)) {
                  throw new ImportRejected(
                    `guard source "${request.source}" is not inside the feature source root "${request.root}"`,
                  );
                }
                return {
                  path: await checkRootFile(rootReal, relative(rootReal, real), request.source),
                  namespace: NS_FEATURE,
                };
              }
              default:
                return reject(`unexpected import "${args.path}" in the generated entry`);
            }
          }
          if (args.path === GUEST_SDK_SPECIFIER) {
            return { path: `guest${SDK_EXT}`, namespace: NS_SDK };
          }
          if (args.namespace === NS_FEATURE) {
            return {
              path: await resolveFeatureImport(rootReal, args.importer, args.path),
              namespace: NS_FEATURE,
            };
          }
          if (args.namespace === NS_SDK) {
            return { path: resolveSdkImport(args.importer, args.path), namespace: NS_SDK };
          }
          return reject(`unexpected import "${args.path}" from namespace "${args.namespace}"`);
        } catch (error) {
          if (error instanceof ImportRejected) {
            return reject(error.message);
          }
          throw error;
        }
      });

      pluginBuild.onLoad({ filter: /.*/, namespace: NS_ENTRY }, (args) => ({
        contents: args.path === 'prelude.js' ? PRELUDE : entryContents(request.raw),
        loader: 'js',
      }));

      pluginBuild.onLoad({ filter: /.*/, namespace: NS_FEATURE }, async (args) => {
        // Re-checked at load time: the tree must not have changed since resolution.
        const rel = await checkRootFile(rootReal, args.path, args.path);
        return {
          contents: await readFile(join(rootReal, rel)),
          loader: extname(rel) === '.ts' ? 'ts' : 'js',
        };
      });

      pluginBuild.onLoad({ filter: /.*/, namespace: NS_SDK }, async (args) => {
        if (!SDK_FILES.has(args.path)) {
          return { errors: [{ text: `"${args.path}" is not a guest-side SDK file` }] };
        }
        return {
          contents: await readFile(join(SDK_DIR, args.path)),
          loader: SDK_EXT === '.ts' ? 'ts' : 'js',
        };
      });
    },
  };
}

const UNANALYZABLE: ReadonlySet<string> = new Set([
  'unsupported-dynamic-import',
  'unsupported-require-call',
]);

function formatMessage(message: Message): string {
  const where =
    message.location === null
      ? ''
      : `${message.location.file}:${message.location.line}:${message.location.column}: `;
  const note = UNANALYZABLE.has(message.id)
    ? '; require() and dynamic import() are not allowed in guards'
    : '';
  return `${where}${message.text}${note}`;
}

function isBuildFailure(error: unknown): error is BuildFailure {
  return error instanceof Error && 'errors' in error && Array.isArray(error.errors);
}

export type BundleOutcome =
  | { readonly ok: true; readonly code: string }
  | { readonly ok: false; readonly errors: readonly string[] };

/** Bundles one guard into a single ES2020 CommonJS script (what the Extism JS PDK accepts). */
export async function bundleInProcess(request: BundleRequest): Promise<BundleOutcome> {
  let rootReal: string;
  try {
    rootReal = await realpath(request.root);
  } catch {
    return { ok: false, errors: [`feature source root "${request.root}" does not exist`] };
  }
  if (rootReal === parse(rootReal).root) {
    return { ok: false, errors: ['the feature source root cannot be the filesystem root'] };
  }
  try {
    const result = await build({
      entryPoints: [ENTRY_ID],
      bundle: true,
      write: false,
      format: 'cjs',
      target: 'es2020',
      platform: 'neutral',
      // No tsconfig, no package.json lookups: resolution is entirely the plugin's.
      tsconfigRaw: {},
      legalComments: 'none',
      charset: 'utf8',
      logLevel: 'silent',
      // Imports esbuild cannot analyze (`require(x)`, `import(x)`) are warnings by default.
      logOverride: {
        'unsupported-dynamic-import': 'error',
        'unsupported-require-call': 'error',
      },
      plugins: [confineGuardImports(request, rootReal)],
    });
    if (result.warnings.length > 0) {
      return { ok: false, errors: result.warnings.map(formatMessage) };
    }
    const [output] = result.outputFiles;
    if (output === undefined) {
      return { ok: false, errors: ['esbuild produced no output'] };
    }
    return { ok: true, code: output.text };
  } catch (error) {
    if (isBuildFailure(error)) {
      return { ok: false, errors: error.errors.map(formatMessage) };
    }
    throw error;
  }
}

/** Default feature source root for a guard: its own directory. */
export function defaultRoot(source: string): string {
  return dirname(source);
}

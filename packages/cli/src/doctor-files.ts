/**
 * `doctor`'s checks of the app's files, without running anything: installed packages, the server
 * module's guard against client bundles, client components that import server code, the route
 * file and the `resolveUser` TODO.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';

import { RESOLVE_USER_TODO } from './init-templates.ts';

/** The defaults `@eachform/react` renders without a component map. */
export const DEFAULT_COMPONENTS: ReadonlySet<string> = new Set([
  'Stack',
  'Text',
  'Badge',
  'Alert',
  'KeyValue',
  'PanelFallback',
  'Panel',
  'Form',
  'Checkbox',
  'Input',
  'Select',
  'List',
  'ListItem',
  'Link',
  'Button',
  'ConfirmDialog',
  'SubmitStatus',
  // Field kinds (ADR-0035): defaults exist; `doctor-kinds.ts` advises mapping them.
  'DateInput',
  'DateTimeInput',
  'MoneyInput',
  'TextArea',
  'ReferenceSelect',
  'Summary',
  'Board',
]);

/** The installed version of `name` as the app resolves it, or undefined. */
export function installedVersion(root: string, name: string): string | undefined {
  const candidates = [join(root, 'node_modules', name, 'package.json')];
  try {
    const require = createRequire(join(root, 'package.json'));
    candidates.push(require.resolve(`${name}/package.json`));
  } catch {
    // not resolvable through exports; the direct path above may still exist
  }
  for (const file of candidates) {
    try {
      const version: unknown = Reflect.get(JSON.parse(readFileSync(file, 'utf8')), 'version');
      if (typeof version === 'string') return version;
    } catch {
      // try the next one
    }
  }
  return undefined;
}

/** Whether the module's first statements import `server-only`. */
export function importsServerOnly(source: string): boolean {
  return /^\s*import\s+['"]server-only['"]/mu.test(source.split('\n').slice(0, 40).join('\n'));
}

/** Whether the `resolveUser` TODO that `init` writes is still there. */
export function resolveUserTodo(source: string): boolean {
  return source.includes(RESOLVE_USER_TODO);
}

const SOURCE = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts']);
const SKIP = new Set([
  'node_modules',
  '.next',
  '.git',
  'dist',
  'build',
  'out',
  '.eachform',
  '.turbo',
]);
const MAX_FILES = 5000;

export function sourceFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= MAX_FILES) return;
      if (entry.name.startsWith('.') && entry.name !== '.') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP.has(entry.name)) walk(path);
      } else if (entry.isFile() && SOURCE.has(extname(entry.name))) {
        found.push(path);
      }
    }
  };
  walk(root);
  return found;
}

/** `'use client'` as the file's directive (before any other statement). */
export function isClientModule(source: string): boolean {
  const head = source.replaceAll(/^\s*(\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)/gu, '').trimStart();
  return /^['"]use client['"]/u.test(head);
}

const IMPORT = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]/gu;

/**
 * Client components (`'use client'`) that import `@eachform/server` or the server module, as
 * paths relative to `root`. Relative imports are resolved; aliases (`@/…`) match by their path
 * tail.
 */
export function clientImportsOfServer(root: string, serverModule: string): string[] {
  const serverStem = resolve(serverModule).replace(/\.(ts|mts|js|mjs)$/u, '');
  const tail = relative(root, serverStem).split(sep).join('/');
  const tailNoSrc = tail.replace(/^src\//u, '');
  const offenders: string[] = [];
  for (const file of sourceFiles(root)) {
    let source: string;
    try {
      if (statSync(file).size > 512 * 1024) continue;
      source = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (!isClientModule(source)) continue;
    for (const match of source.matchAll(IMPORT)) {
      const specifier = match[1] ?? match[2] ?? '';
      const stem = specifier.replace(/\.(ts|mts|js|mjs)$/u, '');
      const hit =
        specifier === '@eachform/server' ||
        specifier.startsWith('@eachform/server/') ||
        (specifier.startsWith('.') && resolve(dirname(file), stem) === serverStem) ||
        (!specifier.startsWith('.') &&
          (stem.endsWith(`/${tail}`) || stem.endsWith(`/${tailNoSrc}`)));
      if (hit) {
        offenders.push(relative(root, file).split(sep).join('/'));
        break;
      }
    }
  }
  return offenders;
}

/** The route files that serve `basePath` in a Next.js app directory. */
export function routeFiles(
  root: string,
  appDir: string,
  basePath: string,
): { readonly single: string | undefined; readonly separate: readonly string[] } {
  const dir = join(root, appDir, ...basePath.split('/').filter(Boolean));
  let single: string | undefined;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && /^\[\[?\.\.\.[^\]]+\]\]?$/u.test(entry.name)) {
        const file = ['route.ts', 'route.js', 'route.tsx'].map((name) =>
          join(dir, entry.name, name),
        );
        const hit = file.find((candidate) => existsSync(candidate));
        if (hit !== undefined) single = relative(root, hit).split(sep).join('/');
      }
    }
  } catch {
    // no such directory
  }
  const separate = ['slots', 'submit', 'pages', 'page-submit'].filter((name) =>
    existsSync(join(dir, name, 'route.ts')),
  );
  return { single, separate };
}

/**
 * Catalog components without a default renderer that no client module mentions (as `Name:` or
 * `Name,` in a components map): each needs a mapping in `<FeatureSlot components={…}>`.
 */
export function unmappedComponents(root: string, names: readonly string[]): string[] {
  const needed = names.filter((name) => !DEFAULT_COMPONENTS.has(name));
  if (needed.length === 0) return [];
  const mentioned = new Set<string>();
  for (const { source } of clientModules(root)) {
    for (const name of needed) {
      if (mentions(source, name)) mentioned.add(name);
    }
  }
  return needed.filter((name) => !mentioned.has(name));
}

/** Whether `source` names `name` as a components-map entry (`Name:`, `Name,` or `Name }`). */
const mentions = (source: string, name: string): boolean =>
  new RegExp(`\\b${name}\\s*[:,}]`, 'u').test(source);

/** The app's client modules (`'use client'`, at most 512 KiB each) and their paths. */
function* clientModules(
  root: string,
): Generator<{ readonly file: string; readonly source: string }> {
  for (const file of sourceFiles(root)) {
    let source: string;
    try {
      if (statSync(file).size > 512 * 1024) continue;
      source = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (isClientModule(source)) yield { file, source };
  }
}

/**
 * Client modules with a host components map (they map `List` or `ListItem`) but no `Summary`,
 * as paths relative to `root`: a page's summary there renders with the eachform default
 * component, which needs `@eachform/react/styles` to look like the rest of the app.
 */
export function mapsWithoutSummary(root: string): string[] {
  return mapsWithout(root, 'Summary');
}

/**
 * Client modules with a host components map but no `Board` (ADR-0038): a page's board there
 * renders with the eachform default, which needs `@eachform/react/styles` to match the app.
 */
export function mapsWithoutBoard(root: string): string[] {
  return mapsWithout(root, 'Board');
}

/**
 * Source files importing the E6-x experiment's `regions-experimental` entry points, which E6-p
 * removed (ADR-0031), relative to `root`.
 */
export function experimentalRegionImports(root: string): string[] {
  const found: string[] = [];
  for (const file of sourceFiles(root)) {
    try {
      if (statSync(file).size > 512 * 1024) continue;
      const source = readFileSync(file, 'utf8');
      if (/['"]@eachform\/(?:server|react)\/regions-experimental['"]/u.test(source)) {
        found.push(relative(root, file));
      }
    } catch {
      // unreadable: not ours to judge
    }
  }
  return found;
}

/** Client modules mapping `List` or `ListItem` but not `component`, relative to `root`. */
function mapsWithout(root: string, component: string): string[] {
  const found: string[] = [];
  for (const { file, source } of clientModules(root)) {
    const maps = /\bList(?:Item)?\s*:/u.test(source);
    if (maps && !mentions(source, component)) found.push(relative(root, file).split(sep).join('/'));
  }
  return found;
}

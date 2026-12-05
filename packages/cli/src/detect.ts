/** What kind of app a directory holds: framework, layout and package manager (`eachform init`). */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { CliError } from './errors.ts';

export type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun';

export interface AppShape {
  readonly root: string;
  /** `next-app`: Next.js with the App Router; `fetch`: anything else (a Fetch handler). */
  readonly framework: 'next-app' | 'fetch';
  /** The App Router directory (`app` or `src/app`), for `next-app`. */
  readonly appDir: string | undefined;
  /** Whether sources live under `src/`. */
  readonly src: boolean;
  readonly packageManager: PackageManager;
  /** Every dependency the package declares (runtime and dev), by name. */
  readonly dependencies: Readonly<Record<string, string>>;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function record(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

/** The package manager the lockfile (or `packageManager`) names; npm without either. */
export function packageManagerOf(root: string, declared: unknown): PackageManager {
  if (typeof declared === 'string') {
    const name = declared.split('@')[0];
    if (name === 'pnpm' || name === 'yarn' || name === 'bun' || name === 'npm') return name;
  }
  if (existsSync(join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(root, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(root, 'bun.lock')) || existsSync(join(root, 'bun.lockb'))) return 'bun';
  return 'npm';
}

/** The command that adds `packages` with `manager`. */
export function addCommand(manager: PackageManager, packages: readonly string[]): string {
  const verb = manager === 'npm' ? 'install' : 'add';
  return `${manager} ${verb} ${packages.join(' ')}`;
}

/**
 * Detects the app in `root` (the directory with its `package.json`).
 *
 * @throws {CliError} without a readable `package.json`
 */
export function detectApp(root: string): AppShape {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    throw new CliError(`no readable package.json in ${root}`, {
      code: 'EF0201',
      fix: 'Run `eachform init` in your app’s directory (the one with package.json).',
    });
  }
  const get = (key: string): unknown =>
    typeof manifest === 'object' && manifest !== null ? Reflect.get(manifest, key) : undefined;
  const dependencies = { ...record(get('devDependencies')), ...record(get('dependencies')) };
  const appDir = ['src/app', 'app'].find((dir) => isDirectory(join(root, dir)));
  const next = dependencies['next'] !== undefined && appDir !== undefined;
  return {
    root,
    framework: next ? 'next-app' : 'fetch',
    appDir: next ? appDir : undefined,
    src: isDirectory(join(root, 'src')),
    packageManager: packageManagerOf(root, get('packageManager')),
    dependencies,
  };
}

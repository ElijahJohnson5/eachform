/**
 * `eachform.json`: an app's one project file, committed at its root (`eachform init` and
 * `eachform link` write it). It names the linked app and environment, the control plane, the
 * server module and where the contract and catalog exports go, and the local development
 * settings (`dev`, which replaces `eachform.dev.json`). It holds no secret: tokens stay in the
 * user's config file or `EACHFORM_TOKEN`, runtime keys in `.eachform/`.
 *
 * The file is repository content, so every path in it must stay inside the app, and `apiUrl`
 * never sends the stored token anywhere: the token goes to the URL the user logged in to, and a
 * different `apiUrl` is reported (EF0162) instead of followed. Schema:
 * `packages/cli/eachform.schema.json`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { writeFileAtomic } from './dev-config.ts';
import type { KitPins } from './devkit.ts';
import { CliError, printable } from './errors.ts';

export const PROJECT_FILE = 'eachform.json';
/** The schema `$schema` points to, from an app that installed the CLI. */
export const PROJECT_SCHEMA = './node_modules/@eachform/cli/eachform.schema.json';

export const DEFAULTS = {
  server: 'src/eachform/server.ts',
  contract: 'eachform/contract.json',
  catalog: 'eachform/catalog.json',
  previews: 'eachform/previews',
  runtimePort: 7171,
  studioPath: '/studio',
} as const;

/** The `dev` section: `eachform dev` settings. */
export interface ProjectDev {
  /** The dev kit directory (relative to the app, or absolute). Default: found automatically. */
  readonly kit?: string;
  /** An app-maintained runtime installation config (`eachform.local.json`), relative. */
  readonly config?: string;
  /** Feature ids installed from the kit's fixtures. */
  readonly fixtures?: readonly string[];
  /** Loopback port of the local runtime. Default 7171. */
  readonly runtimePort?: number;
  /** The dev tenant to map for Studio (your tenant id). */
  readonly tenant?: string;
  /** Where the app mounts Studio, for the URL `eachform dev` prints. Default `/studio`. */
  readonly studioPath?: string;
  /** The kit pins `eachform dev trust` records. */
  readonly pins?: KitPins;
}

/**
 * `server` as a command instead of a module: a host in any language prints its description,
 * contract and catalog as one JSON object (`eachform-probe.schema.json`). Run without a shell.
 */
export interface ServerCommand {
  /** The program and its arguments, e.g. `["cargo", "run", "-q", "--bin", "eachform-describe"]`. */
  readonly command: readonly string[];
  /** Where it runs, relative to the app. Default: the app directory. */
  readonly cwd?: string;
  /** Variables added to its environment (after the app's `.env*` files). */
  readonly env?: Readonly<Record<string, string>>;
  /** How long it may take. Default 60 s. */
  readonly timeoutMs?: number;
}

/** The longest `server.timeoutMs` (a first `cargo run` may compile for minutes). */
export const MAX_COMMAND_TIMEOUT_MS = 900_000;

/** The parsed file. Every member is optional; commands say what they need. */
export interface ProjectFile {
  readonly app?: string;
  readonly environment?: string;
  readonly apiUrl?: string;
  /** The app's origin in development (production sets `APP_ORIGIN`). */
  readonly origin?: string;
  /** The server module that calls `createEachformServer`, or a command that describes the server. */
  readonly server?: string | ServerCommand;
  /** Node import conditions for loading the server module (`react-server` is always on). */
  readonly conditions?: readonly string[];
  readonly exports?: { readonly contract?: string; readonly catalog?: string };
  /** Directory of `<feature>.preview.json` fixtures for `templates offer`. */
  readonly previews?: string;
  readonly dev?: ProjectDev;
}

/** A loaded project: where it is and what it says. */
export interface Project {
  /** The app directory (where `eachform.json` is). */
  readonly root: string;
  readonly path: string;
  readonly file: ProjectFile;
}

const TOP = new Set([
  '$schema',
  '$comment',
  'app',
  'environment',
  'apiUrl',
  'origin',
  'server',
  'conditions',
  'exports',
  'previews',
  'dev',
]);
const COMMAND = new Set(['command', 'cwd', 'env', 'timeoutMs']);
const DEV = new Set(['kit', 'config', 'fixtures', 'runtimePort', 'tenant', 'studioPath', 'pins']);
const SLUG = /^[a-z][a-z0-9-]{0,62}$/u;
const FEATURE = /^[a-z][a-z0-9-]{0,62}$/u;
const TENANT = /^[!-~]{1,128}$/u;
const CONDITION = /^[A-Za-z0-9@][A-Za-z0-9@._/-]{0,63}$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

/** The names of the members the schema allows (the schema test compares them). */
export const PROJECT_KEYS: {
  readonly top: readonly string[];
  readonly dev: readonly string[];
  readonly command: readonly string[];
} = {
  top: [...TOP],
  dev: [...DEV],
  command: [...COMMAND],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(path: string, message: string): CliError {
  return new CliError(`${path}: ${message}`, { code: 'EF0202' });
}

/** A relative path that stays inside the app (no `..`, not absolute). */
export function insidePath(value: unknown, where: string, path: string): string {
  if (
    typeof value !== 'string' ||
    value === '' ||
    value.length > 300 ||
    value.startsWith('/') ||
    /^[A-Za-z]:/u.test(value) ||
    value.split(/[/\\]/u).includes('..')
  ) {
    throw invalid(path, `"${where}" must be a relative path inside the app (no "..")`);
  }
  return value;
}

function slug(value: unknown, where: string, path: string): string {
  if (typeof value !== 'string' || !SLUG.test(value)) {
    throw invalid(path, `"${where}" must be a slug (lowercase letters, digits and -)`);
  }
  return value;
}

function originOf(value: unknown, where: string, path: string): string {
  let url: URL | undefined;
  try {
    url = typeof value === 'string' ? new URL(value) : undefined;
  } catch {
    url = undefined;
  }
  if (url === undefined || !/^https?:$/u.test(url.protocol) || url.origin !== value) {
    throw invalid(path, `"${where}" must be an origin such as http://localhost:3000 (no path)`);
  }
  return url.origin;
}

function apiUrlOf(value: unknown, path: string): string {
  let url: URL | undefined;
  try {
    url = typeof value === 'string' ? new URL(value) : undefined;
  } catch {
    url = undefined;
  }
  if (
    url === undefined ||
    !/^https?:$/u.test(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw invalid(path, '"apiUrl" must be the control plane URL (https://…, no credentials)');
  }
  return url.href.replace(/\/$/u, '');
}

function parseDev(value: unknown, path: string): ProjectDev {
  if (!isRecord(value)) throw invalid(path, '"dev" must be an object');
  for (const key of Object.keys(value)) {
    if (!DEV.has(key)) throw invalid(path, `unknown setting "dev.${printable(key, 60)}"`);
  }
  const { kit, config, fixtures, runtimePort, tenant, studioPath, pins } = value;
  if (kit !== undefined && (typeof kit !== 'string' || kit === '')) {
    throw invalid(path, '"dev.kit" must name the dev kit directory');
  }
  if (
    fixtures !== undefined &&
    (!Array.isArray(fixtures) ||
      !fixtures.every((id) => typeof id === 'string' && FEATURE.test(id)))
  ) {
    throw invalid(path, '"dev.fixtures" must be a list of feature ids');
  }
  if (
    runtimePort !== undefined &&
    (typeof runtimePort !== 'number' ||
      !Number.isInteger(runtimePort) ||
      runtimePort < 1024 ||
      runtimePort > 65535)
  ) {
    throw invalid(path, '"dev.runtimePort" must be a port number from 1024 to 65535');
  }
  if (tenant !== undefined && (typeof tenant !== 'string' || !TENANT.test(tenant))) {
    throw invalid(path, '"dev.tenant" must be your tenant id (printable, no spaces)');
  }
  if (
    studioPath !== undefined &&
    (typeof studioPath !== 'string' || !/^\/[A-Za-z0-9._~/-]*$/u.test(studioPath))
  ) {
    throw invalid(path, '"dev.studioPath" must be a path such as /studio');
  }
  if (pins !== undefined && !isRecord(pins)) throw invalid(path, '"dev.pins" must be an object');
  return {
    ...(kit === undefined ? {} : { kit }),
    ...(config === undefined ? {} : { config: insidePath(config, 'dev.config', path) }),
    ...(Array.isArray(fixtures) ? { fixtures: fixtures.map(String) } : {}),
    ...(typeof runtimePort === 'number' ? { runtimePort } : {}),
    ...(typeof tenant === 'string' ? { tenant } : {}),
    ...(typeof studioPath === 'string' ? { studioPath } : {}),
    // Checked in depth where they are used (`dev-config.ts`).
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- shape checked by parsePins
    ...(pins === undefined ? {} : { pins: pins as unknown as KitPins }),
  };
}

/** An argument or environment value: a string without NUL, at most 4096 characters. */
function isArgument(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && !value.includes('\0');
}

function parseServer(value: unknown, path: string): string | ServerCommand {
  if (typeof value === 'string') return insidePath(value, 'server', path);
  if (!isRecord(value)) {
    throw invalid(path, '"server" must be the server module\'s path or { "command": [...] }');
  }
  for (const key of Object.keys(value)) {
    if (!COMMAND.has(key)) throw invalid(path, `unknown setting "server.${printable(key, 60)}"`);
  }
  const { command, cwd, env, timeoutMs } = value;
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    command.length > 64 ||
    !command.every(isArgument) ||
    command[0] === ''
  ) {
    throw invalid(
      path,
      '"server.command" must list the program and its arguments, e.g. ["cargo", "run", "--bin", "eachform-describe"]',
    );
  }
  if (
    env !== undefined &&
    (!isRecord(env) ||
      Object.keys(env).length > 64 ||
      !Object.entries(env).every(([name, item]) => ENV_NAME.test(name) && isArgument(item)))
  ) {
    throw invalid(path, '"server.env" must map variable names to strings');
  }
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 1000 ||
      timeoutMs > MAX_COMMAND_TIMEOUT_MS)
  ) {
    throw invalid(
      path,
      `"server.timeoutMs" must be milliseconds from 1000 to ${MAX_COMMAND_TIMEOUT_MS}`,
    );
  }
  return {
    command: command.map(String),
    ...(cwd === undefined ? {} : { cwd: insidePath(cwd, 'server.cwd', path) }),
    ...(isRecord(env)
      ? { env: Object.fromEntries(Object.entries(env).map(([name, item]) => [name, String(item)])) }
      : {}),
    ...(typeof timeoutMs === 'number' ? { timeoutMs } : {}),
  };
}

/**
 * Parses and checks the text of `eachform.json`.
 *
 * @throws {CliError} EF0202 naming the first invalid setting
 */
export function parseProject(text: string, path: string = PROJECT_FILE): ProjectFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw invalid(path, 'not valid JSON');
  }
  if (!isRecord(raw)) throw invalid(path, 'must be a JSON object');
  for (const key of Object.keys(raw)) {
    if (!TOP.has(key)) throw invalid(path, `unknown setting "${printable(key, 60)}"`);
  }
  const { app, environment, apiUrl, origin, server, conditions, exports, previews, dev } = raw;
  if (
    conditions !== undefined &&
    (!Array.isArray(conditions) ||
      conditions.length > 8 ||
      !conditions.every((item) => typeof item === 'string' && CONDITION.test(item)))
  ) {
    throw invalid(path, '"conditions" must be a list of Node import condition names');
  }
  let exported: ProjectFile['exports'];
  if (exports !== undefined) {
    if (!isRecord(exports)) throw invalid(path, '"exports" must be an object');
    for (const key of Object.keys(exports)) {
      if (key !== 'contract' && key !== 'catalog') {
        throw invalid(path, `unknown setting "exports.${printable(key, 60)}"`);
      }
    }
    exported = {
      ...(exports['contract'] === undefined
        ? {}
        : { contract: insidePath(exports['contract'], 'exports.contract', path) }),
      ...(exports['catalog'] === undefined
        ? {}
        : { catalog: insidePath(exports['catalog'], 'exports.catalog', path) }),
    };
  }
  return {
    ...(app === undefined ? {} : { app: slug(app, 'app', path) }),
    ...(environment === undefined ? {} : { environment: slug(environment, 'environment', path) }),
    ...(apiUrl === undefined ? {} : { apiUrl: apiUrlOf(apiUrl, path) }),
    ...(origin === undefined ? {} : { origin: originOf(origin, 'origin', path) }),
    ...(server === undefined ? {} : { server: parseServer(server, path) }),
    ...(Array.isArray(conditions) ? { conditions: conditions.map(String) } : {}),
    ...(exported === undefined ? {} : { exports: exported }),
    ...(previews === undefined ? {} : { previews: insidePath(previews, 'previews', path) }),
    ...(dev === undefined ? {} : { dev: parseDev(dev, path) }),
  };
}

/** The directory with `eachform.json` at or above `cwd`, or undefined. */
export function findProjectRoot(cwd: string): string | undefined {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, PROJECT_FILE))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Reads the project at or above `cwd`; undefined when there is none. */
export function loadProject(cwd: string): Project | undefined {
  const root = findProjectRoot(cwd);
  if (root === undefined) return undefined;
  const path = join(root, PROJECT_FILE);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new CliError(`cannot read ${path}`, { code: 'EF0202' });
  }
  return { root, path, file: parseProject(text, path) };
}

/** Like {@link loadProject}, but a missing file is an error (EF0201). */
export function requireProject(cwd: string): Project {
  const project = loadProject(cwd);
  if (project === undefined) {
    throw new CliError(`no ${PROJECT_FILE} in ${cwd} or above it`, { code: 'EF0201' });
  }
  return project;
}

/**
 * The file's paths with defaults applied, absolute. `server` is undefined when the server is a
 * command (`ServerCommand`), not a module.
 */
export function projectPaths(project: Project): {
  readonly server: string | undefined;
  readonly contract: string;
  readonly catalog: string;
  readonly previews: string;
} {
  const { file, root } = project;
  return {
    server:
      typeof file.server === 'object' ? undefined : join(root, file.server ?? DEFAULTS.server),
    contract: join(root, file.exports?.contract ?? DEFAULTS.contract),
    catalog: join(root, file.exports?.catalog ?? DEFAULTS.catalog),
    previews: join(root, file.previews ?? DEFAULTS.previews),
  };
}

/** The serialized file: `$schema` first, then the settings in a stable order. */
export function projectText(file: ProjectFile): string {
  const ordered = {
    $schema: PROJECT_SCHEMA,
    ...(file.app === undefined ? {} : { app: file.app }),
    ...(file.environment === undefined ? {} : { environment: file.environment }),
    ...(file.apiUrl === undefined ? {} : { apiUrl: file.apiUrl }),
    ...(file.origin === undefined ? {} : { origin: file.origin }),
    ...(file.server === undefined ? {} : { server: file.server }),
    ...(file.conditions === undefined ? {} : { conditions: file.conditions }),
    ...(file.exports === undefined ? {} : { exports: file.exports }),
    ...(file.previews === undefined ? {} : { previews: file.previews }),
    ...(file.dev === undefined ? {} : { dev: file.dev }),
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/**
 * Writes `eachform.json` in `root` with `changes` applied to what is there (other settings are
 * kept), after checking the result. Returns the path.
 */
export function updateProject(root: string, changes: Partial<ProjectFile>): string {
  const path = join(root, PROJECT_FILE);
  const current = existsSync(path) ? parseProject(readFileSync(path, 'utf8'), path) : {};
  const next: ProjectFile = { ...current, ...changes };
  const text = projectText(next);
  parseProject(text, path);
  writeFileAtomic(path, text, 0o644);
  return path;
}

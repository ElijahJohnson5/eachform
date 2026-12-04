/**
 * CLI settings: flags, then `EACHFORM_API_URL` / `EACHFORM_TOKEN`, then the config file
 * (`$EACHFORM_CONFIG`, else `$XDG_CONFIG_HOME/adaptive/config.json`, else
 * `~/.config/adaptive/config.json`). The file holds a bearer token, so it is written with mode
 * 0600 (directory 0700), atomically, and refused when it is a symlink, not owned by the user, or
 * readable by group or others.
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { CliError } from './errors.ts';

/** What the config file stores. */
export interface StoredConfig {
  readonly apiUrl?: string;
  readonly token?: string;
}

/** Environment and home directory the CLI runs with (injected in tests). */
export interface ConfigEnvironment {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
}

const MAX_CONFIG_BYTES = 64 * 1024;
/** CLI tokens are `adp_u_` + 44 alphanumerics; accept any header-safe token of sane length. */
const TOKEN = /^[A-Za-z0-9_.~+/=-]{16,512}$/;

export function configPath({ env, home }: ConfigEnvironment): string {
  const explicit = env['EACHFORM_CONFIG'];
  if (explicit) return explicit;
  const base = env['XDG_CONFIG_HOME'] || join(home, '.config');
  // Stored identity, not a missed rename: keeps existing logins working.
  return join(base, 'adaptive', 'config.json');
}

/** Checks a token's shape (never echoes it). */
export function checkToken(token: string, source: string): string {
  const trimmed = token.trim();
  if (!TOKEN.test(trimmed)) {
    throw new CliError(
      `${source} is not a valid token (expected 16 to 512 characters from A-Z a-z 0-9 _ . ~ + / = -)`,
    );
  }
  return trimmed;
}

function currentUid(): number | undefined {
  return typeof process.getuid === 'function' ? process.getuid() : undefined;
}

/**
 * Reads the config file, or `{}` when there is none.
 *
 * @throws {CliError} for a symlink, another owner, group/world access or invalid content
 */
export function readConfig(environment: ConfigEnvironment): StoredConfig {
  const path = configPath(environment);
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {};
    throw new CliError(`cannot read the config file ${path}`);
  }
  if (stats.isSymbolicLink())
    throw new CliError(`refusing the config file ${path}: it is a symlink`);
  if (!stats.isFile()) throw new CliError(`refusing the config file ${path}: not a regular file`);
  const uid = currentUid();
  if (uid !== undefined && stats.uid !== uid) {
    throw new CliError(`refusing the config file ${path}: it belongs to another user`);
  }
  if ((stats.mode & 0o077) !== 0) {
    const mode = (stats.mode & 0o777).toString(8).padStart(4, '0');
    throw new CliError(
      `refusing the config file ${path}: group or others can access it (mode ${mode}); it holds a token. Run: chmod 600 ${path}`,
    );
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let text: string;
  try {
    const size = fstatSync(fd).size;
    if (size > MAX_CONFIG_BYTES) throw new CliError(`the config file ${path} is too large`);
    const buffer = Buffer.alloc(size);
    let read = 0;
    while (read < size) {
      const n = readSync(fd, buffer, read, size - read, read);
      if (n === 0) break;
      read += n;
    }
    text = buffer.subarray(0, read).toString('utf8');
  } finally {
    closeSync(fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliError(`the config file ${path} is not valid JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CliError(`the config file ${path} must be a JSON object`);
  }
  const apiUrl: unknown = Reflect.get(parsed, 'apiUrl');
  const token: unknown = Reflect.get(parsed, 'token');
  if (apiUrl !== undefined && typeof apiUrl !== 'string') {
    throw new CliError(`the config file ${path}: apiUrl must be a string`);
  }
  if (token !== undefined && typeof token !== 'string') {
    throw new CliError(`the config file ${path}: token must be a string`);
  }
  return {
    ...(apiUrl === undefined ? {} : { apiUrl }),
    ...(token === undefined ? {} : { token: checkToken(token, `the token in ${path}`) }),
  };
}

/** Writes the config file atomically with mode 0600 (directory created 0700). Returns its path. */
export function writeConfig(environment: ConfigEnvironment, config: StoredConfig): string {
  const path = configPath(environment);
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.config.${randomBytes(8).toString('hex')}.tmp`);
  // O_EXCL + O_NOFOLLOW: never write through a planted file or symlink.
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, `${JSON.stringify(config, null, 2)}\n`);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(temporary, { force: true });
    throw error;
  }
  closeSync(fd);
  renameSync(temporary, path);
  return path;
}

/** Deletes the config file. Returns whether there was one. */
export function removeConfig(environment: ConfigEnvironment): boolean {
  const path = configPath(environment);
  try {
    lstatSync(path);
  } catch {
    return false;
  }
  rmSync(path, { force: true });
  return true;
}

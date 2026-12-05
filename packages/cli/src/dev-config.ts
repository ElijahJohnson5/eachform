/**
 * `eachform.dev.json`: an app's committed local development settings for `eachform dev`. It names
 * the dev kit, the app's installation config, the kit fixtures to install, the runtime port and
 * the app origin, and it records the kit pins (`pins`, written by `eachform dev trust`). It holds
 * no secret: the runtime key is generated per checkout into `.eachform/`.
 */

import { randomBytes } from 'node:crypto';
import { closeSync, constants, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { Digest } from '@eachform/protocol';

import { parseLocalPins } from './devkit-local.ts';
import type { KitPins } from './devkit.ts';
import { CliError, printable } from './errors.ts';

export const DEV_CONFIG = 'eachform.dev.json';

export interface DevConfig {
  /** The dev kit directory, relative to the app (or absolute). */
  readonly kit: string;
  /** The app's runtime installation config (`eachform.local.json`), relative to the app. */
  readonly config: string;
  /** Feature IDs whose bundles come from the kit's fixtures instead of the app. */
  readonly fixtures: readonly string[];
  /** Loopback port the runtime is published on. */
  readonly runtimePort: number;
  /** The app's origin as browsers send it (`APP_ORIGIN` for the host). */
  readonly appOrigin: string;
  readonly pins?: KitPins;
}

const KEYS = new Set(['$comment', 'kit', 'config', 'fixtures', 'runtimePort', 'appOrigin', 'pins']);
const DIGEST = /^sha256:[0-9a-f]{64}$/u;
const FEATURE = /^[a-z][a-z0-9-]{0,62}$/u;

function isDigest(value: unknown): value is Digest {
  return typeof value === 'string' && DIGEST.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function digests(value: unknown, what: string): Record<string, Digest> {
  if (!isRecord(value)) throw new CliError(`${what} must be an object`);
  return Object.fromEntries(
    Object.entries(value).map(([key, digest]): [string, Digest] => {
      if (!isDigest(digest)) {
        throw new CliError(`${what}.${printable(key, 80)} must be sha256:<64 lowercase hex>`);
      }
      return [key, digest];
    }),
  );
}

function parsePins(value: unknown, what: string): KitPins {
  if (!isRecord(value) || !isRecord(value['runtimeImage'])) {
    throw new CliError(`${what} must be an object with runtimeImage, sdk and fixtures`);
  }
  const image = digests(value['runtimeImage'], `${what}.runtimeImage`);
  const { id, archive } = image;
  if (id === undefined || archive === undefined || Object.keys(image).length !== 2) {
    throw new CliError(`${what}.runtimeImage must have exactly id and archive`);
  }
  const local = parseLocalPins(value['local'], `${what}.local`);
  return {
    kit: typeof value['kit'] === 'string' ? value['kit'] : 'unknown',
    runtimeImage: { id, archive },
    sdk: digests(value['sdk'], `${what}.sdk`),
    fixtures: digests(value['fixtures'], `${what}.fixtures`),
    ...(local === undefined ? {} : { local }),
  };
}

/** Parses and checks the text of `eachform.dev.json`. */
export function parseDevConfig(text: string, what: string = DEV_CONFIG): DevConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new CliError(`${what} is not valid JSON`);
  }
  if (!isRecord(raw)) throw new CliError(`${what} must be a JSON object`);
  for (const key of Object.keys(raw)) {
    if (!KEYS.has(key)) throw new CliError(`${what}: unknown setting ${printable(key, 60)}`);
  }
  const { kit, config, fixtures, runtimePort, appOrigin } = raw;
  if (typeof kit !== 'string' || kit === '')
    throw new CliError(`${what}: kit must name the dev kit directory`);
  if (
    typeof config !== 'string' ||
    config === '' ||
    config.startsWith('/') ||
    config.split(/[/\\]/u).includes('..')
  ) {
    throw new CliError(
      `${what}: config must be a relative path inside the app to eachform.local.json`,
    );
  }
  if (
    !Array.isArray(fixtures) ||
    !fixtures.every((id) => typeof id === 'string' && FEATURE.test(id))
  ) {
    throw new CliError(`${what}: fixtures must be a list of feature IDs`);
  }
  if (
    typeof runtimePort !== 'number' ||
    !Number.isInteger(runtimePort) ||
    runtimePort < 1024 ||
    runtimePort > 65535
  ) {
    throw new CliError(`${what}: runtimePort must be a port number from 1024 to 65535`);
  }
  let origin: URL | undefined;
  try {
    origin = typeof appOrigin === 'string' ? new URL(appOrigin) : undefined;
  } catch {
    origin = undefined;
  }
  if (
    typeof appOrigin !== 'string' ||
    origin === undefined ||
    !/^https?:$/u.test(origin.protocol) ||
    origin.origin !== appOrigin
  ) {
    throw new CliError(
      `${what}: appOrigin must be an origin such as http://127.0.0.1:3000 (scheme, host and port; no path)`,
    );
  }
  return {
    kit,
    config,
    fixtures: fixtures.filter((id): id is string => typeof id === 'string'),
    runtimePort,
    appOrigin,
    ...(raw['pins'] === undefined ? {} : { pins: parsePins(raw['pins'], `${what}: pins`) }),
  };
}

/** Reads `<appDir>/eachform.dev.json`. */
export async function readDevConfig(appDir: string): Promise<DevConfig> {
  const path = join(appDir, DEV_CONFIG);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    throw new CliError(
      `no ${DEV_CONFIG} in ${appDir}. Run eachform dev commands from the app's root directory (the one with ${DEV_CONFIG}).`,
    );
  }
  return parseDevConfig(text, path);
}

/**
 * Writes `content` to `path` atomically with `mode`: a fresh temporary file (O_EXCL, O_NOFOLLOW,
 * so never through a planted file or symlink), fsync, rename.
 */
export function writeFileAtomic(path: string, content: string, mode: number): void {
  const temporary = join(dirname(path), `.${randomBytes(8).toString('hex')}.tmp`);
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode,
  );
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(temporary, { force: true });
    throw error;
  }
  closeSync(fd);
  renameSync(temporary, path);
}

/** Sets `pins` in `<appDir>/eachform.dev.json`, keeping every other setting as written. */
export async function writeDevConfigPins(appDir: string, pins: KitPins): Promise<string> {
  const path = join(appDir, DEV_CONFIG);
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!isRecord(raw)) throw new CliError(`${path} must be a JSON object`);
  const updated = { ...raw, pins };
  parseDevConfig(JSON.stringify(updated), path);
  writeFileAtomic(path, `${JSON.stringify(updated, null, 2)}\n`, 0o644);
  return path;
}

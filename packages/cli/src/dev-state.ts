// The generated state directory of `eachform dev`: the dev key, host and runtime env files and
// the assembled runtime config.

import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { chmod, cp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { parseDocument } from '@eachform/protocol';
import type { LocalInstallationConfig } from '@eachform/protocol';

import { DEV_CONFIG, writeFileAtomic } from './dev-config.ts';
import type { DevConfig } from './dev-config.ts';
import { contained } from './devkit.ts';
import type { VerifiedKit } from './devkit.ts';
import { CliError } from './errors.ts';
import { pinLocalConfig } from './local-config.ts';

/** The generated state directory in the app (gitignored): key, runtime config, host env. */
export const STATE_DIR = '.eachform';
export const KEY_ID = 'dev';

export function stateDir(appDir: string): string {
  const dir = join(appDir, STATE_DIR);
  try {
    if (lstatSync(dir).isSymbolicLink()) throw new CliError(`refusing ${dir}: it is a symlink`);
  } catch (error) {
    if (error instanceof CliError) throw error;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

const KEY_LINE = /^dev:[0-9a-f]{64}$/u;

/**
 * The checkout's runtime key (`.eachform/runtime-key`, `dev:<64 hex>`, mode 0600): read, or
 * generated once. Returns the secret (hex).
 */
export function ensureKey(state: string): string {
  const path = join(state, 'runtime-key');
  try {
    const stats = lstatSync(path);
    if (!stats.isFile()) throw new CliError(`refusing ${path}: not a regular file`);
    const line = readFileSync(path, 'utf8').trim();
    if (KEY_LINE.test(line)) {
      chmodSync(path, 0o600);
      return line.slice(KEY_ID.length + 1);
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
  }
  const secret = randomBytes(32).toString('hex');
  writeFileAtomic(path, `${KEY_ID}:${secret}\n`, 0o600);
  return secret;
}

export function keyFingerprint(secret: string): string {
  return createHash('sha256').update(`eachform dev key\n${secret}`).digest('hex').slice(0, 16);
}

/** The host's environment: `.eachform/dev.env` (mode 0600). */
export function writeDevEnv(state: string, config: DevConfig, secret: string): string {
  const path = join(state, 'dev.env');
  writeFileAtomic(
    path,
    [
      '# Written by `eachform dev up` for this checkout: local development settings and credential.',
      '# Do not commit or share. Start the host with: node --env-file=.eachform/dev.env <server>',
      `APP_ORIGIN=${config.appOrigin}`,
      `EACHFORM_RUNTIME_URL=http://127.0.0.1:${config.runtimePort}`,
      `EACHFORM_RUNTIME_KEY_ID=${KEY_ID}`,
      `EACHFORM_RUNTIME_SECRET=${secret}`,
      '',
    ].join('\n'),
    0o600,
  );
  return path;
}

/** The runtime container's environment, read by `docker run --env-file` (mode 0600). */
export function writeRuntimeEnv(state: string, secret: string): string {
  const path = join(state, 'runtime.env');
  writeFileAtomic(
    path,
    `EACHFORM_RUNTIME_KEYS=${KEY_ID}:${secret}\nEACHFORM_RUNTIME_LOG=info\n`,
    0o600,
  );
  return path;
}

// --- Runtime config assembly --------------------------------------------------------------------

/** Makes a tree readable by the container's non-root user: directories 0755, files 0644. */
async function makeReadable(dir: string): Promise<void> {
  await chmod(dir, 0o755);
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  await Promise.all(
    entries.map((entry) =>
      chmod(join(entry.parentPath, entry.name), entry.isDirectory() ? 0o755 : 0o644),
    ),
  );
}

/**
 * Assembles the runtime's config directory at `out`: the app's `eachform.local.json`, the
 * contract it names, the app's own feature bundles and the kit fixtures listed in `fixtures`,
 * then pins the config to the contract and manifests (`contractDigest`, `manifestDigest`).
 */
export async function assembleRuntimeConfig(
  appDir: string,
  config: DevConfig,
  kit: Pick<VerifiedKit, 'fixtures'>,
  out: string,
): Promise<LocalInstallationConfig> {
  const source = join(appDir, config.config);
  const sourceDir = dirname(source);
  let local: LocalInstallationConfig;
  try {
    local = parseDocument('local-installation-config', await readFile(source));
  } catch {
    throw new CliError(`${source} is missing or not a valid eachform.local.json`);
  }
  for (const id of config.fixtures) {
    if (local.features[id] === undefined) {
      throw new CliError(
        `${DEV_CONFIG} lists fixture ${id}, but ${config.config} has no feature ${id}`,
      );
    }
  }
  await rm(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true, mode: 0o755 });
  const contract = contained(sourceDir, local.contract, `${config.config} contract`);
  const contractOut = contained(out, local.contract, `${config.config} contract`);
  mkdirSync(dirname(contractOut), { recursive: true });
  try {
    await cp(contract, contractOut);
  } catch {
    throw new CliError(
      `no contract at ${contract}. Export the host's contract first (the app's eachform:up script does: it runs the contract export, then eachform dev up).`,
    );
  }
  for (const [id, feature] of Object.entries(local.features)) {
    if (feature === undefined) continue;
    const from =
      kit.fixtures.get(id) ??
      contained(sourceDir, feature.bundle, `${config.config} feature ${id}`);
    const to = contained(out, feature.bundle, `${config.config} feature ${id}`);
    try {
      // oxlint-disable-next-line no-await-in-loop -- a few bundles
      await cp(from, to, { recursive: true });
    } catch {
      throw new CliError(`cannot copy the bundle of feature ${id} from ${from}`);
    }
  }
  await writeFile(join(out, 'eachform.local.json'), JSON.stringify(local));
  const pinned = await pinLocalConfig(join(out, 'eachform.local.json'));
  await makeReadable(out);
  return pinned;
}

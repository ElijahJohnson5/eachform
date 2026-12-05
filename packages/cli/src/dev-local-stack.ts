/**
 * The local stack's state and Docker side for `eachform dev --local` (ADR-0034): the state
 * directory and its generated secrets, the compose env file, the images (loaded from the verified
 * kit, tagged by ID), the SLH-DSA dev keys and `docker compose` itself.
 *
 * Everything generated stays in the app's `.eachform/stack/` (0700, files 0600; `.eachform/` is
 * gitignored by `eachform init`): database and object-store passwords, the Console's APP_KEY, the
 * signing keys, the tokens and the runtime cache. Data lives in the compose project's named
 * volumes, never in a shared directory. The services run as the developer's own uid so they can
 * read those 0600 files through their bind mounts.
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { writeFileAtomic } from './dev-config.ts';
import { firstLine } from './dev-docker.ts';
import { appKey } from './dev-docker.ts';
import type { DevIo, ExecResult } from './dev-io.ts';
import { stateDir } from './dev-state.ts';
import { LOCAL_IMAGES, byImage, checkArchive } from './devkit-local.ts';
import type { LocalImageName, LocalPins, VerifiedLocal } from './devkit-local.ts';
import { CliError, printable } from './errors.ts';

const COMPOSE_TIMEOUT_MS = 300_000;
const LOAD_TIMEOUT_MS = 600_000;
const DOCKER_TIMEOUT_MS = 30_000;

/** The Console's default loopback port (`EACHFORM_LOCAL_CONSOLE_PORT` overrides it). */
export const DEFAULT_CONSOLE_PORT = 8790;

/** The local stack of one app directory. */
export interface LocalStack {
  /** `eachform-local-<hash of the app directory>`: one stack per app, found again on re-runs. */
  readonly project: string;
  /** `.eachform/stack` (absolute). */
  readonly state: string;
  readonly compose: string;
  readonly composeDir: string;
  readonly envFile: string;
  readonly consolePort: number;
  readonly runtimePort: number;
}

/** Secrets generated once per stack (`secrets.json`, 0600). */
interface Secrets {
  readonly appKey: string;
  readonly pgSuperuser: string;
  readonly controlDb: string;
  readonly runtimeDb: string;
  readonly s3: string;
}

export function projectName(appDir: string): string {
  return `eachform-local-${createHash('sha256').update(appKey(appDir)).digest('hex').slice(0, 12)}`;
}

/** `.eachform/stack` and its subdirectories, 0700. */
export function localState(appDir: string): string {
  const state = join(stateDir(appDir), 'stack');
  for (const dir of [
    state,
    join(state, 'keys'),
    join(state, 'builds'),
    join(state, 'runtime-cache'),
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return state;
}

const hex = (bytes: number): string => randomBytes(bytes).toString('hex');

function readSecrets(state: string): Secrets {
  const path = join(state, 'secrets.json');
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const get = (key: string): string | undefined => {
      const value: unknown =
        typeof raw === 'object' && raw !== null ? Reflect.get(raw, key) : undefined;
      return typeof value === 'string' && value !== '' ? value : undefined;
    };
    const [key, pgSuperuser, controlDb, runtimeDb, s3] = [
      'appKey',
      'pgSuperuser',
      'controlDb',
      'runtimeDb',
      's3',
    ].map(get);
    if (key && pgSuperuser && controlDb && runtimeDb && s3) {
      return { appKey: key, pgSuperuser, controlDb, runtimeDb, s3 };
    }
  } catch {
    // generated below
  }
  const secrets: Secrets = {
    appKey: `base64:${randomBytes(32).toString('base64')}`,
    pgSuperuser: hex(24),
    controlDb: hex(24),
    runtimeDb: hex(24),
    s3: hex(24),
  };
  writeFileAtomic(path, `${JSON.stringify(secrets, null, 2)}\n`, 0o600);
  return secrets;
}

/** A 0600 file in the state directory holding one token (read by a container). */
export function writeSecretFile(state: string, name: string, value: string): string {
  const path = join(state, name);
  writeFileAtomic(path, `${value}\n`, 0o600);
  return path;
}

export function readSecretFile(state: string, name: string): string | undefined {
  try {
    const value = readFileSync(join(state, name), 'utf8').trim();
    return value === '' ? undefined : value;
  } catch {
    return undefined;
  }
}

function port(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1024 || value > 65535) {
    throw new CliError(`${name} must be a port number from 1024 to 65535`);
  }
  return value;
}

/** The stack of `appDir`, from the verified kit bundle. */
export function localStack(
  appDir: string,
  local: Pick<VerifiedLocal, 'compose' | 'composeDir'>,
  runtimePort: number,
  env: Readonly<Record<string, string | undefined>>,
): LocalStack {
  const state = localState(appDir);
  return {
    project: projectName(appDir),
    state,
    compose: local.compose,
    composeDir: local.composeDir,
    envFile: join(state, 'compose.env'),
    consolePort: port(env, 'EACHFORM_LOCAL_CONSOLE_PORT', DEFAULT_CONSOLE_PORT),
    runtimePort,
  };
}

/** What the compose file needs besides the generated secrets. */
export interface ComposeSettings {
  readonly images: Readonly<Record<LocalImageName, string>>;
  readonly runtimeKey: string;
  readonly environmentId?: string;
  readonly dockerGid: number;
  readonly dockerSocket: string;
}

function ids(): { uid: number; gid: number } {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 65532;
  const gid = typeof process.getgid === 'function' ? process.getgid() : 65532;
  // Never run the services as root, even when the CLI is.
  return uid === 0 ? { uid: 65532, gid: 65532 } : { uid, gid };
}

/** The Docker socket the build worker gets, and its group (for `group_add`). */
export function dockerSocket(env: Readonly<Record<string, string | undefined>>): {
  path: string;
  gid: number;
} {
  const host = env['DOCKER_HOST'];
  const path =
    host?.startsWith('unix://') === true ? host.slice('unix://'.length) : '/var/run/docker.sock';
  try {
    return { path, gid: statSync(path).gid };
  } catch {
    throw new CliError(
      `the build worker needs the Docker socket, but ${path} cannot be read (set DOCKER_HOST=unix://<socket> when it is elsewhere)`,
      { code: 'EF0406' },
    );
  }
}

/** Writes `compose.env` (0600): every variable compose.local.yml reads. */
export function writeComposeEnv(stack: LocalStack, settings: ComposeSettings): void {
  const secrets = readSecrets(stack.state);
  const { uid, gid } = ids();
  const lines: Record<string, string | number> = {
    COMPOSE_PROJECT_NAME: stack.project,
    EACHFORM_LOCAL_STATE: stack.state,
    EACHFORM_LOCAL_UID: uid,
    EACHFORM_LOCAL_GID: gid,
    EACHFORM_LOCAL_DOCKER_GID: settings.dockerGid,
    EACHFORM_LOCAL_DOCKER_SOCKET: settings.dockerSocket,
    EACHFORM_LOCAL_CONSOLE_PORT: stack.consolePort,
    EACHFORM_LOCAL_RUNTIME_PORT: stack.runtimePort,
    EACHFORM_LOCAL_MANAGEMENT_IMAGE: settings.images.management,
    EACHFORM_LOCAL_BUILD_WORKER_IMAGE: settings.images.buildWorker,
    EACHFORM_LOCAL_TOOLCHAIN_IMAGE: settings.images.toolchain,
    EACHFORM_LOCAL_RUNTIME_IMAGE: settings.images.runtime,
    EACHFORM_LOCAL_APP_KEY: secrets.appKey,
    EACHFORM_LOCAL_PG_SUPERUSER_PASSWORD: secrets.pgSuperuser,
    EACHFORM_LOCAL_CONTROL_DB_PASSWORD: secrets.controlDb,
    EACHFORM_LOCAL_RUNTIME_DB_PASSWORD: secrets.runtimeDb,
    EACHFORM_LOCAL_S3_SECRET: secrets.s3,
    // Placeholder until the environment exists: only the runtime service reads it.
    EACHFORM_LOCAL_ENVIRONMENT_ID: settings.environmentId ?? 'pending',
    EACHFORM_RUNTIME_KEYS: settings.runtimeKey,
  };
  for (const [name, value] of Object.entries(lines)) {
    if (/[\n\r"'$]/u.test(String(value))) throw new CliError(`refusing ${name}: unsafe characters`);
  }
  writeFileAtomic(
    stack.envFile,
    [
      '# Written by `eachform dev --local`: the local stack settings and secrets. Do not commit or share.',
      ...Object.entries(lines).map(([name, value]) => `${name}=${value}`),
      '',
    ].join('\n'),
    0o600,
  );
}

/** `docker compose` for the stack. */
export async function compose(
  io: DevIo,
  stack: LocalStack,
  args: readonly string[],
  timeoutMs: number = COMPOSE_TIMEOUT_MS,
): Promise<ExecResult> {
  return io.exec(
    'docker',
    [
      'compose',
      '--project-name',
      stack.project,
      '--file',
      stack.compose,
      '--project-directory',
      stack.composeDir,
      '--env-file',
      stack.envFile,
      ...args,
    ],
    timeoutMs,
  );
}

/** The non-empty lines of a command's output. */
const nonEmpty = (text: string | undefined): string[] =>
  (text ?? '').split('\n').filter((line) => line.trim() !== '');

/** Runs compose and fails with the last lines of the named services' logs. */
export async function composeOrFail(
  io: DevIo,
  stack: LocalStack,
  args: readonly string[],
  what: string,
  services: readonly string[] = [],
): Promise<string> {
  const result = await compose(io, stack, args);
  if (result.code === 0) return result.stdout;
  if (result.error === 'not-found') {
    throw new CliError('Docker is required for eachform dev --local, but docker is not on PATH', {
      code: 'EF0406',
    });
  }
  const logs =
    services.length === 0
      ? undefined
      : await compose(io, stack, ['logs', '--no-color', '--tail', '20', ...services]);
  // The services' last log lines, then compose's own last lines (its error is the very last).
  const composeLines = nonEmpty(result.stderr).slice(-8);
  for (const line of [...nonEmpty(logs?.stdout).slice(-24), ...composeLines]) {
    io.stderr(`  ${printable(line, 400)}`);
  }
  const cause = composeLines.at(-1)?.trim() ?? `exit ${String(result.code)}`;
  throw new CliError(
    `${what} failed: ${printable(cause, 300)} (docker compose -p ${stack.project}; log above)`,
    { code: 'EF0406' },
  );
}

/** Whether Docker has an image under one of `digests`; returns the one it has. */
async function present(io: DevIo, digests: readonly string[]): Promise<string | undefined> {
  for (const digest of digests) {
    // oxlint-disable-next-line no-await-in-loop -- at most two lookups
    const result = await io.exec(
      'docker',
      ['image', 'inspect', '--format', '{{.Id}}', digest],
      DOCKER_TIMEOUT_MS,
    );
    if (result.code === 0 && result.stdout.trim() === digest) return digest;
  }
  return undefined;
}

/**
 * Makes sure Docker has every pinned image (loading a verified archive when it has not) and tags
 * each `eachform-local/<name>:<id prefix>` for compose. Returns the tags.
 */
export async function ensureLocalImages(
  io: DevIo,
  local: VerifiedLocal,
  pins: LocalPins,
  step: (label: string) => void,
): Promise<Record<LocalImageName, string>> {
  const tags = new Map<LocalImageName, string>();
  const loaded: string[] = [];
  for (const name of LOCAL_IMAGES) {
    const pin = pins.images[name];
    const candidates = [pin.manifest, pin.id];
    // oxlint-disable-next-line no-await-in-loop -- four images, in order
    let found = await present(io, candidates);
    if (found === undefined) {
      const archive = local.images[name].path;
      // oxlint-disable-next-line no-await-in-loop -- verify before Docker reads it
      await checkArchive(name, archive, pin);
      io.stdout(`..  loading the ${name} image from ${archive}`);
      // oxlint-disable-next-line no-await-in-loop -- one load at a time
      const load = await io.exec(
        'docker',
        ['load', '--quiet', '--input', archive],
        LOAD_TIMEOUT_MS,
      );
      if (load.code !== 0) {
        throw new CliError(`docker load failed: ${firstLine(load.stderr || load.stdout)}`, {
          code: 'EF0406',
        });
      }
      // oxlint-disable-next-line no-await-in-loop -- after the load
      found = await present(io, candidates);
      if (found === undefined) {
        throw new CliError(
          `docker load finished, but Docker has no image ${pin.id}; refusing to run anything else`,
          {
            code: 'EF0406',
          },
        );
      }
      loaded.push(name);
    }
    const tag = `eachform-local/${name.toLowerCase()}:${pin.id.slice('sha256:'.length, 'sha256:'.length + 12)}`;
    // oxlint-disable-next-line no-await-in-loop -- cheap
    const tagged = await io.exec('docker', ['tag', found, tag], DOCKER_TIMEOUT_MS);
    if (tagged.code !== 0)
      throw new CliError(`docker tag failed: ${firstLine(tagged.stderr)}`, { code: 'EF0406' });
    tags.set(name, tag);
  }
  step(
    loaded.length === 0
      ? 'local stack images already in Docker'
      : `loaded ${loaded.join(', ')} image(s)`,
  );
  return byImage((name) => tags.get(name) ?? '');
}

const KEY_FILES = [
  'root.key.json',
  'root.pub.json',
  'online.key.json',
  'online.pub.json',
  'trust-root.json',
  'online.cert.json',
];

/**
 * The stack's SLH-DSA dev keys in `<state>/keys` (as `crates/keytool/scripts/dev-keys.sh` makes
 * them): a root, an online key certified for artifacts, snapshots and indexes, and the trust root.
 * Made once with the management image's keytool, offline, as the developer's uid. The certificate
 * is renewed when it no longer verifies. Dev only: the root key sits on disk.
 */
export async function ensureKeys(io: DevIo, stack: LocalStack, image: string): Promise<boolean> {
  const dir = join(stack.state, 'keys');
  const { uid, gid } = ids();
  const keytool = (args: readonly string[]): Promise<ExecResult> =>
    io.exec(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        'none',
        '--read-only',
        '--cap-drop',
        'ALL',
        '--user',
        `${uid}:${gid}`,
        '--mount',
        `type=bind,source=${dir},target=/keys`,
        '--entrypoint',
        '/usr/local/bin/eachform-keytool',
        image,
        ...args,
      ],
      120_000,
    );
  const all = KEY_FILES.every((file) => existsSync(join(dir, file)));
  if (all) {
    const verified = await keytool([
      'verify',
      '--trust',
      '/keys/trust-root.json',
      '--type',
      'key-certificate',
      '/keys/online.cert.json',
    ]);
    if (verified.code === 0) return false;
  }
  const run = async (args: readonly string[]): Promise<void> => {
    const result = await keytool(args);
    if (result.code !== 0) {
      throw new CliError(
        `eachform-keytool ${args[0] ?? ''} failed: ${firstLine(result.stderr || result.stdout)}`,
        {
          code: 'EF0406',
        },
      );
    }
  };
  rmSync(join(dir, 'online.cert.json'), { force: true });
  if (!existsSync(join(dir, 'root.key.json')) || !existsSync(join(dir, 'root.pub.json'))) {
    rmSync(join(dir, 'trust-root.json'), { force: true });
    await run([
      'gen-root',
      '--key-id',
      'dev-root',
      '--out',
      '/keys/root.key.json',
      '--public',
      '/keys/root.pub.json',
    ]);
    await run(['trust-root', '--root', '/keys/root.pub.json', '--out', '/keys/trust-root.json']);
  } else if (!existsSync(join(dir, 'trust-root.json'))) {
    await run(['trust-root', '--root', '/keys/root.pub.json', '--out', '/keys/trust-root.json']);
  }
  if (!existsSync(join(dir, 'online.key.json')) || !existsSync(join(dir, 'online.pub.json'))) {
    await run([
      'gen-key',
      '--key-id',
      'dev-online',
      '--out',
      '/keys/online.key.json',
      '--public',
      '/keys/online.pub.json',
    ]);
  }
  await run([
    'certify',
    '--root',
    '/keys/root.key.json',
    '--key',
    '/keys/online.pub.json',
    '--purposes',
    'artifact,snapshot,index',
    '--days',
    '90',
    '--out',
    '/keys/online.cert.json',
  ]);
  return true;
}

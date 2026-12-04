/**
 * `eachform dev up | down | status | trust | pin`: run the Eachform runtime for local development
 * of one app, from a pinned dev kit, with one command and without a Rust toolchain.
 *
 * `dev up` checks the prerequisites (Node, the Docker CLI and daemon), checks the kit against the
 * app's pins in `eachform.dev.json` (image archive checksum and image ID, SDK tarballs and the
 * installed packages, fixtures) before anything reaches Docker, assembles and pins the runtime's
 * local installation config from the app's exported contract and the kit fixtures, generates a
 * per-checkout HMAC key, loads the image if Docker does not have it, and runs it by image ID with
 * the hardening of `infra/compose.runtime.yml`, published on 127.0.0.1 only. It waits for health
 * and writes `.eachform/dev.env` for the host (`node --env-file=.eachform/dev.env …`). The key is
 * a local development credential: it is written to files with mode 0600 and never printed.
 */

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, cp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';

import { digestJson, parseDocument } from '@eachform/protocol';
import type { Digest, LocalInstallationConfig } from '@eachform/protocol';

import type { CommandIo } from './commands.ts';
import { DEV_CONFIG, readDevConfig, writeDevConfigPins, writeFileAtomic } from './dev-config.ts';
import type { DevConfig } from './dev-config.ts';
import { contained, pinsForKit, verifyInstalledSdk, verifyKit } from './devkit.ts';
import type { KitPins, VerifiedKit } from './devkit.ts';
import { CliError, printable } from './errors.ts';
import { pinLines, pinLocalConfig } from './local-config.ts';

/** The oldest Node the SDKs and the dev tooling are exercised on. */
export const MIN_NODE = '26.14.0';
/** The generated state directory in the app (gitignored): key, runtime config, host env. */
export const STATE_DIR = '.eachform';
export const KEY_ID = 'dev';
const HEALTH_TIMEOUT_MS = 60_000;
const DOCKER_TIMEOUT_MS = 30_000;
const LOAD_TIMEOUT_MS = 600_000;

/** A finished child process. `error` is set when it could not run or ran too long. */
export interface ExecResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: 'not-found' | 'timeout' | 'failed';
}

/** Everything `eachform dev` touches outside itself: real in `nodeDevIo`, fakes in tests. */
export interface DevIo extends CommandIo {
  readonly cwd: string;
  readonly nodeVersion: string;
  readonly exec: (
    command: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<ExecResult>;
  /** Whether something listens on 127.0.0.1:`port` (a bind test, then a bounded connect probe). */
  readonly portInUse: (port: number) => Promise<boolean>;
  /** GET `url` with a timeout; the parsed JSON of a 2xx answer, else undefined. */
  readonly getJson: (url: string, timeoutMs: number) => Promise<unknown>;
}

// --- Real implementations -----------------------------------------------------------------------

function realExec(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<ExecResult> {
  return new Promise((done) => {
    execFile(
      command,
      [...args],
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
      (error, stdout, stderr) => {
        if (error === null) return done({ code: 0, stdout, stderr });
        const code = typeof error.code === 'number' ? error.code : null;
        if (error.code === 'ENOENT') return done({ code, stdout, stderr, error: 'not-found' });
        if (error.killed === true) return done({ code, stdout, stderr, error: 'timeout' });
        return done(
          code === null ? { code, stdout, stderr, error: 'failed' } : { code, stdout, stderr },
        );
      },
    );
  });
}

function canBind(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer();
    server.once('error', () => done(false));
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () =>
      server.close(() => done(true)),
    );
  });
}

/**
 * Something answers a connect. On some hosts (WSL2) a connect to a closed loopback port gets no
 * RST and hangs in SYN-SENT, so no answer within a second counts as free.
 */
function answers(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port, timeout: 1000 });
    const finish = (open: boolean): void => {
      socket.destroy();
      done(open);
    };
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function realGetJson(url: string, timeoutMs: number): Promise<unknown> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    return body;
  } catch {
    return undefined;
  }
}

/** The real `DevIo` for the current process. */
export function nodeDevIo(io: CommandIo): DevIo {
  return {
    ...io,
    cwd: process.cwd(),
    nodeVersion: process.versions.node,
    exec: realExec,
    portInUse: async (port) => !(await canBind(port)) || (await answers(port)),
    getJson: realGetJson,
  };
}

// --- Helpers ------------------------------------------------------------------------------------

function versionParts(version: string): number[] {
  return version.split('.').map((part) => Number.parseInt(part, 10) || 0);
}

function versionAtLeast(found: string, minimum: string): boolean {
  const [a, b] = [versionParts(found), versionParts(minimum)];
  for (let i = 0; i < 3; i += 1) {
    const [x = 0, y = 0] = [a[i], b[i]];
    if (x !== y) return x > y;
  }
  return true;
}

export function checkNode(version: string): void {
  if (!versionAtLeast(version, MIN_NODE)) {
    throw new CliError(
      `Node ${MIN_NODE} or newer is required (this is Node ${version}). Install it from https://nodejs.org or with your version manager (for example: mise use node@${MIN_NODE}, or nvm install ${MIN_NODE}), then run this again.`,
    );
  }
}

function firstLine(text: string): string {
  return printable(
    text
      .trim()
      .split('\n')
      .find((line) => line.trim() !== '') ?? 'no output',
    300,
  );
}

/** A step timer: prints `ok  <step> (<ms> ms)`. */
function stepper(io: DevIo): (label: string) => void {
  let last = io.now();
  return (label) => {
    const now = io.now();
    io.stdout(`ok  ${label} (${Math.round(now - last)} ms)`);
    last = now;
  };
}

/** The app directory as a stable key: its real path. */
function appKey(appDir: string): string {
  try {
    return realpathSync(appDir);
  } catch {
    return resolve(appDir);
  }
}

/** The container of an app directory and port: deterministic, so a re-run finds it. */
export function containerName(appDir: string, port: number): string {
  const hash = createHash('sha256').update(appKey(appDir)).digest('hex').slice(0, 12);
  return `eachform-dev-${hash}-${port}`;
}

const LABEL_APP = 'dev.eachform.app';
const LABEL_FINGERPRINT = 'dev.eachform.fingerprint';

/** Checks the Docker CLI and daemon. Returns the daemon's platform (`linux/amd64`). */
export async function dockerPreflight(io: DevIo): Promise<string> {
  const result = await io.exec(
    'docker',
    ['version', '--format', '{{.Server.Os}}/{{.Server.Arch}}'],
    DOCKER_TIMEOUT_MS,
  );
  if (result.error === 'not-found') {
    throw new CliError(
      'Docker is required to run the Eachform runtime, but the docker command was not found on PATH. Install Docker Desktop (macOS, Windows) or Docker Engine (Linux): https://docs.docker.com/get-started/get-docker/ , start it, then run this again.',
    );
  }
  if (result.error === 'timeout') {
    throw new CliError(
      `Docker did not answer within ${DOCKER_TIMEOUT_MS / 1000} s (docker version). Check that Docker is running and responsive, then run this again.`,
    );
  }
  const platform = result.stdout.trim();
  if (result.code !== 0 || !/^[a-z0-9]+\/[a-z0-9_]+$/u.test(platform)) {
    throw new CliError(
      `cannot reach the Docker daemon: ${firstLine(result.stderr || result.stdout)}. Start Docker Desktop (or the Docker service, for example: sudo systemctl start docker), check DOCKER_HOST and the current context (docker context ls), then run this again.`,
    );
  }
  return platform;
}

function samePlatform(image: string, daemon: string): boolean {
  const [os, arch] = image.split('/');
  return daemon === `${os}/${arch}`;
}

function requirePins(config: DevConfig): KitPins {
  if (config.pins === undefined) {
    throw new CliError(
      `${DEV_CONFIG} pins no dev kit yet. Put the kit from your Eachform provider at "${config.kit}", review it and record its pins with: npx eachform dev trust (then commit ${DEV_CONFIG}).`,
    );
  }
  return config.pins;
}

// --- State directory, key and env files --------------------------------------------------------

function stateDir(appDir: string): string {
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

function keyFingerprint(secret: string): string {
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
function writeRuntimeEnv(state: string, secret: string): string {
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

// --- Docker -------------------------------------------------------------------------------------

async function docker(
  io: DevIo,
  args: readonly string[],
  timeoutMs = DOCKER_TIMEOUT_MS,
): Promise<ExecResult> {
  return io.exec('docker', args, timeoutMs);
}

interface ContainerState {
  readonly running: boolean;
  readonly fingerprint: string;
}

async function inspectContainer(io: DevIo, name: string): Promise<ContainerState | undefined> {
  const result = await docker(io, [
    'container',
    'inspect',
    '--format',
    `{{.State.Running}} {{index .Config.Labels "${LABEL_FINGERPRINT}"}}`,
    name,
  ]);
  if (result.code !== 0) return undefined;
  const [running, fingerprint = ''] = result.stdout.trim().split(' ');
  return { running: running === 'true', fingerprint };
}

/** Containers `eachform dev` started for this app directory (any port). */
async function appContainers(io: DevIo, appDir: string): Promise<string[]> {
  const result = await docker(io, [
    'ps',
    '--all',
    '--filter',
    `label=${LABEL_APP}=${appKey(appDir)}`,
    '--format',
    '{{.Names}}',
  ]);
  if (result.code !== 0) throw new CliError(`docker ps failed: ${firstLine(result.stderr)}`);
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

async function removeContainer(io: DevIo, name: string): Promise<void> {
  await docker(io, ['stop', '--time', '15', name], 30_000);
  const result = await docker(io, ['rm', '--force', name]);
  if (result.code !== 0 && !/no such container/iu.test(result.stderr)) {
    throw new CliError(`cannot remove container ${name}: ${firstLine(result.stderr)}`);
  }
}

/** Makes sure Docker has the kit's image (loading the verified archive if not). Returns its ID. */
async function ensureImage(
  io: DevIo,
  kit: VerifiedKit,
  step: (label: string) => void,
): Promise<Digest> {
  // The image ID is the manifest digest in a containerd image store and the config digest in
  // Docker's classic store; both come from the archive, whose checksum was pinned.
  const candidates = [kit.image.manifestDigest, kit.image.configDigest];
  const present = async (): Promise<Digest | undefined> => {
    for (const id of candidates) {
      // oxlint-disable-next-line no-await-in-loop -- at most two lookups
      const result = await docker(io, ['image', 'inspect', '--format', '{{.Id}}', id]);
      if (result.code === 0 && result.stdout.trim() === id) return id;
    }
    return undefined;
  };
  const found = await present();
  if (found !== undefined) {
    step(`runtime image ${found} already in Docker`);
    return found;
  }
  io.stdout(`..  loading the runtime image from ${kit.archive}`);
  const load = await docker(io, ['load', '--quiet', '--input', kit.archive], LOAD_TIMEOUT_MS);
  if (load.code !== 0)
    throw new CliError(`docker load failed: ${firstLine(load.stderr || load.stdout)}`);
  const loaded = await present();
  if (loaded === undefined) {
    throw new CliError(
      `docker load finished, but Docker has no image ${candidates.join(' or ')}; refusing to run anything else`,
    );
  }
  step(`loaded runtime image ${loaded}`);
  return loaded;
}

function isHealthy(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    Reflect.get(body, 'status') === 'ok' &&
    Reflect.get(body, 'installationState') === 'known'
  );
}

async function printLogs(io: DevIo, name: string): Promise<void> {
  const logs = await docker(io, ['logs', '--tail', '30', name]);
  const lines = `${logs.stdout}\n${logs.stderr}`.split('\n').filter((line) => line.trim() !== '');
  io.stderr(`last runtime log lines (docker logs ${name}):`);
  for (const line of lines.slice(-30)) io.stderr(`  ${printable(line, 400)}`);
}

async function waitHealthy(io: DevIo, name: string, url: string): Promise<void> {
  const deadline = io.now() + HEALTH_TIMEOUT_MS;
  let checked = io.now();
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- polling
    if (isHealthy(await io.getJson(url, 1000))) return;
    if (io.now() - checked >= 1000) {
      checked = io.now();
      // oxlint-disable-next-line no-await-in-loop -- polling
      const state = await inspectContainer(io, name);
      if (state?.running !== true) {
        // oxlint-disable-next-line no-await-in-loop -- once, then fail
        await printLogs(io, name);
        throw new CliError(
          `the runtime container ${name} stopped during startup (log above). Usually the installation config does not match the contract or a bundle: check ${DEV_CONFIG}, the app's eachform.local.json and the exported contract, then run this again.`,
        );
      }
    }
    if (io.now() >= deadline) {
      // oxlint-disable-next-line no-await-in-loop -- once, then fail
      await printLogs(io, name);
      throw new CliError(
        `the runtime did not report healthy at ${url} within ${HEALTH_TIMEOUT_MS / 1000} s (log above). Check the log, then run eachform dev down and eachform dev up again.`,
      );
    }
    // oxlint-disable-next-line no-await-in-loop -- polling
    await io.sleep(200);
  }
}

// --- Commands -----------------------------------------------------------------------------------

export interface DevOptions {
  readonly kit?: string | undefined;
}

/** `eachform dev up`. */
export async function devUp(io: DevIo, options: DevOptions = {}): Promise<void> {
  const step = stepper(io);
  checkNode(io.nodeVersion);
  const appDir = io.cwd;
  const config = await readDevConfig(appDir);
  const pins = requirePins(config);
  const kitDir = resolve(appDir, options.kit ?? config.kit);
  const platform = await dockerPreflight(io);
  step(`Node ${io.nodeVersion}, Docker daemon ${platform}`);

  const kit = await verifyKit(kitDir, pins, config.fixtures);
  if (!samePlatform(kit.image.platform, platform)) {
    throw new CliError(
      `the kit's runtime image is for ${kit.image.platform}, but Docker runs ${platform} containers. Ask your Eachform provider for a kit built for ${platform}.`,
    );
  }
  await verifyInstalledSdk(appDir, kit);
  step(`kit matches the pins in ${DEV_CONFIG} (kit ${pins.kit})`);

  if (/[,"]/u.test(appDir)) {
    throw new CliError(
      `the app directory ${appDir} contains a comma or a quote, which Docker cannot bind-mount; move the app to a path without them`,
    );
  }
  const state = stateDir(appDir);
  const secret = ensureKey(state);
  const next = join(state, 'runtime.next');
  const current = join(state, 'runtime');
  const pinned = await assembleRuntimeConfig(appDir, config, kit, next);
  for (const [id, digest] of Object.entries(pins.fixtures)) {
    const feature = pinned.features[id];
    if (feature !== undefined && feature.manifestDigest !== digest) {
      throw new CliError(`fixture ${id} changed while it was copied; run this again`);
    }
  }
  step(`runtime config assembled and pinned (contract ${pinned.contractDigest ?? ''})`);

  const port = config.runtimePort;
  const name = containerName(appDir, port);
  const url = `http://127.0.0.1:${port}`;
  const fingerprint = digestJson({
    v: 1,
    image: pins.runtimeImage.id,
    config: pinned,
    key: keyFingerprint(secret),
    port,
  }).slice('sha256:'.length, 'sha256:'.length + 32);
  const existing = await inspectContainer(io, name);
  if (
    existing?.running === true &&
    existing.fingerprint === fingerprint &&
    isHealthy(await io.getJson(`${url}/v1/health`, 2000))
  ) {
    await rm(next, { recursive: true, force: true });
    const envFile = writeDevEnv(state, config, secret);
    io.stdout(`runtime already running with the same pins and config: ${name} at ${url}`);
    io.stdout(`host settings: ${envFile}`);
    return;
  }
  const stale = await appContainers(io, appDir);
  for (const container of stale) {
    // oxlint-disable-next-line no-await-in-loop -- usually one
    await removeContainer(io, container);
  }
  if (stale.length > 0)
    step(
      `removed the previous runtime container (${stale.join(', ')}): pins, config or port changed`,
    );
  await rm(current, { recursive: true, force: true });
  await rename(next, current);

  // Before a possibly slow image load: fail fast on a taken port.
  if (await io.portInUse(port)) {
    throw new CliError(
      `port ${port} on 127.0.0.1 is already in use by another program, so the runtime cannot be published there. Stop that program, or choose another port with "runtimePort" in ${DEV_CONFIG}, then run this again.`,
    );
  }
  const imageId = await ensureImage(io, kit, step);
  const runtimeEnv = writeRuntimeEnv(state, secret);
  const run = await docker(io, [
    'run',
    '--detach',
    '--name',
    name,
    '--label',
    `${LABEL_APP}=${appKey(appDir)}`,
    '--label',
    `${LABEL_FINGERPRINT}=${fingerprint}`,
    // The hardening of infra/compose.runtime.yml.
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--pids-limit',
    '512',
    '--memory',
    '1g',
    '--stop-timeout',
    '15',
    '--env-file',
    runtimeEnv,
    '--mount',
    `type=bind,source=${current},target=/etc/eachform,readonly`,
    // Loopback only: the runtime's API is private to the host backend.
    '--publish',
    `127.0.0.1:${port}:7171`,
    imageId,
  ]);
  if (run.code !== 0) {
    await docker(io, ['rm', '--force', name]);
    if (
      /port is already allocated|address already in use|bind for [^ ]+ failed/iu.test(run.stderr)
    ) {
      throw new CliError(
        `port ${port} on 127.0.0.1 is already in use, so Docker could not publish the runtime there (${firstLine(run.stderr)}). Stop the program using it, or choose another port with "runtimePort" in ${DEV_CONFIG}, then run this again.`,
      );
    }
    throw new CliError(`docker run failed: ${firstLine(run.stderr || run.stdout)}`);
  }
  step(`started container ${name} (image ${imageId}, 127.0.0.1:${port})`);
  await waitHealthy(io, name, `${url}/v1/health`);
  step(`runtime healthy at ${url}`);
  const envFile = writeDevEnv(state, config, secret);
  io.stdout(
    `host settings written to ${envFile} (APP_ORIGIN, EACHFORM_RUNTIME_URL, _KEY_ID, _SECRET; mode 0600)`,
  );
  io.stdout(
    `start the host with: node --env-file=${STATE_DIR}/dev.env <server>   (stop the runtime: eachform dev down)`,
  );
}

/** `eachform dev down`. */
export async function devDown(io: DevIo, options: { purge?: boolean } = {}): Promise<void> {
  const appDir = io.cwd;
  await dockerPreflight(io);
  const containers = await appContainers(io, appDir);
  for (const container of containers) {
    // oxlint-disable-next-line no-await-in-loop -- usually one
    await removeContainer(io, container);
    io.stdout(`stopped and removed ${container}`);
  }
  if (containers.length === 0) io.stdout('no Eachform dev runtime is running for this app');
  if (options.purge === true) {
    await rm(join(appDir, STATE_DIR), { recursive: true, force: true });
    io.stdout(`deleted ${STATE_DIR}/ (runtime key, runtime config, host settings)`);
  } else {
    io.stdout(
      `kept ${STATE_DIR}/ (the runtime key and settings); eachform dev down --purge deletes it`,
    );
  }
}

/** `eachform dev status`. Exit code 1 when the runtime is not running and healthy. */
export async function devStatus(io: DevIo): Promise<void> {
  const appDir = io.cwd;
  const config = await readDevConfig(appDir);
  await dockerPreflight(io);
  const name = containerName(appDir, config.runtimePort);
  const state = await inspectContainer(io, name);
  const url = `http://127.0.0.1:${config.runtimePort}`;
  io.stdout(
    `kit pins:  ${config.pins === undefined ? 'none (run eachform dev trust)' : `${config.pins.kit}, image ${config.pins.runtimeImage.id}`}`,
  );
  io.stdout(
    `container: ${name} ${state === undefined ? '(not created)' : state.running ? '(running)' : '(stopped)'}`,
  );
  const health = state?.running === true ? await io.getJson(`${url}/v1/health`, 2000) : undefined;
  io.stdout(`runtime:   ${url} ${isHealthy(health) ? 'healthy' : 'not healthy'}`);
  if (!isHealthy(health))
    throw new CliError('the dev runtime is not running; start it with eachform dev up');
}

/** `eachform dev trust`: check a kit and record its pins in `eachform.dev.json`. */
export async function devTrust(io: DevIo, options: DevOptions = {}): Promise<void> {
  const appDir = io.cwd;
  const config = await readDevConfig(appDir);
  const kitDir = resolve(appDir, options.kit ?? config.kit);
  const { pins, manifest } = await pinsForKit(kitDir);
  for (const id of config.fixtures) {
    if (pins.fixtures[id] === undefined)
      throw new CliError(`the kit has no fixture ${id}, which ${DEV_CONFIG} uses`);
  }
  io.stdout(`kit ${kitDir}`);
  io.stdout(
    `  version ${manifest.version}, source ${manifest.source.gitSha}${manifest.source.dirty ? ' (with uncommitted changes)' : ''}`,
  );
  io.stdout(
    `  runtime image ${pins.runtimeImage.id} (${manifest.runtime.image.platform}), archive ${pins.runtimeImage.archive}`,
  );
  for (const base of manifest.runtime.image.baseImages) io.stdout(`    built from ${base}`);
  for (const [name, digest] of Object.entries(pins.sdk)) io.stdout(`  ${name} ${digest}`);
  for (const [id, digest] of Object.entries(pins.fixtures)) io.stdout(`  fixture ${id} ${digest}`);
  if (config.pins !== undefined && JSON.stringify(config.pins) === JSON.stringify(pins)) {
    io.stdout(`${DEV_CONFIG} already pins this kit`);
    return;
  }
  const path = await writeDevConfigPins(appDir, pins);
  io.stdout(
    `${config.pins === undefined ? 'pinned' : 'replaced the pins with'} this kit in ${path}. Review the change and commit it.`,
  );
}

/** `eachform dev pin <eachform.local.json>`: pin a runtime config to its contract and manifests. */
export async function devPin(io: CommandIo, file: string): Promise<void> {
  const pinned = await pinLocalConfig(file);
  for (const line of pinLines(pinned)) io.stdout(line);
}

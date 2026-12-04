// Docker for `eachform dev`: preflight, deterministic container names and labels, images,
// container state, logs and health waits.

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

import type { Digest } from '@eachform/protocol';

import { DEV_CONFIG } from './dev-config.ts';
import type { DevIo, ExecResult } from './dev-io.ts';
import type { VerifiedKit } from './devkit.ts';
import { CliError, printable } from './errors.ts';

const HEALTH_TIMEOUT_MS = 60_000;
const DOCKER_TIMEOUT_MS = 30_000;
const LOAD_TIMEOUT_MS = 600_000;

export function firstLine(text: string): string {
  return printable(
    text
      .trim()
      .split('\n')
      .find((line) => line.trim() !== '') ?? 'no output',
    300,
  );
}

/** The app directory as a stable key: its real path. */
export function appKey(appDir: string): string {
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

export const LABEL_APP = 'dev.eachform.app';
export const LABEL_FINGERPRINT = 'dev.eachform.fingerprint';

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

export function samePlatform(image: string, daemon: string): boolean {
  const [os, arch] = image.split('/');
  return daemon === `${os}/${arch}`;
}

export async function docker(
  io: DevIo,
  args: readonly string[],
  timeoutMs: number = DOCKER_TIMEOUT_MS,
): Promise<ExecResult> {
  return io.exec('docker', args, timeoutMs);
}

interface ContainerState {
  readonly running: boolean;
  readonly fingerprint: string;
}

export async function inspectContainer(
  io: DevIo,
  name: string,
): Promise<ContainerState | undefined> {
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
export async function appContainers(io: DevIo, appDir: string): Promise<string[]> {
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

export async function removeContainer(io: DevIo, name: string): Promise<void> {
  await docker(io, ['stop', '--time', '15', name], 30_000);
  const result = await docker(io, ['rm', '--force', name]);
  if (result.code !== 0 && !/no such container/iu.test(result.stderr)) {
    throw new CliError(`cannot remove container ${name}: ${firstLine(result.stderr)}`);
  }
}

/** Makes sure Docker has the kit's image (loading the verified archive if not). Returns its ID. */
export async function ensureImage(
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

export function isHealthy(body: unknown): boolean {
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

export async function waitHealthy(io: DevIo, name: string, url: string): Promise<void> {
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

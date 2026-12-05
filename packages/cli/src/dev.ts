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

import { rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { digestJson } from '@eachform/protocol';

import type { CommandIo } from './commands.ts';
import type { DevConfig } from './dev-config.ts';
import {
  LABEL_APP,
  LABEL_FINGERPRINT,
  appContainers,
  appKey,
  containerName,
  docker,
  dockerPreflight,
  ensureImage,
  firstLine,
  inspectContainer,
  isHealthy,
  removeContainer,
  samePlatform,
  waitHealthy,
} from './dev-docker.ts';
import type { DevIo } from './dev-io.ts';
import { legacyNote, readDevSettings, writeDevPins, writeGeneratedConfig } from './dev-project.ts';
import type { DevSettings } from './dev-project.ts';
import {
  STATE_DIR,
  assembleRuntimeConfig,
  ensureKey,
  keyFingerprint,
  stateDir,
  writeDevEnv,
  writeRuntimeEnv,
} from './dev-state.ts';
import { pinsForKit, verifyInstalledSdk, verifyKit } from './devkit.ts';
import type { KitPins } from './devkit.ts';
import { CliError } from './errors.ts';
import { pinLines, pinLocalConfig } from './local-config.ts';

export { nodeDevIo } from './dev-io.ts';
export type { DevIo, ExecResult } from './dev-io.ts';
export { containerName, dockerPreflight } from './dev-docker.ts';
export { KEY_ID, STATE_DIR, assembleRuntimeConfig, ensureKey, writeDevEnv } from './dev-state.ts';

/** The oldest Node the SDKs and the dev tooling are exercised on. */
export const MIN_NODE = '26.14.0';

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

/** A step timer: prints `ok  <step> (<ms> ms)`. */
function stepper(io: DevIo): (label: string) => void {
  let last = io.now();
  return (label) => {
    const now = io.now();
    io.stdout(`ok  ${label} (${Math.round(now - last)} ms)`);
    last = now;
  };
}

function requirePins(config: DevConfig, file: string): KitPins {
  if (config.pins === undefined) {
    throw new CliError(
      `${file} pins no dev kit yet. Put the kit from your Eachform provider at "${config.kit}", review it and record its pins with: npx eachform dev trust (then commit ${file}).`,
      { code: 'EF0402' },
    );
  }
  return config.pins;
}

/** The app's dev settings (the deprecation note for `eachform.dev.json` on stderr). */
async function settingsOf(
  io: DevIo,
  kit?: string,
): Promise<{ settings: DevSettings; appDir: string }> {
  const settings = await readDevSettings(io.cwd, process.env, kit);
  if (settings.source === 'legacy') io.stderr(legacyNote(io.cwd));
  return { settings, appDir: settings.project?.root ?? io.cwd };
}

// --- Commands -----------------------------------------------------------------------------------

export interface DevOptions {
  readonly kit?: string | undefined;
}

/** `eachform dev up`. */
export async function devUp(io: DevIo, options: DevOptions = {}): Promise<void> {
  const step = stepper(io);
  checkNode(io.nodeVersion);
  const { settings, appDir } = await settingsOf(io, options.kit);
  const { config } = settings;
  const pins = requirePins(config, settings.file);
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
  step(`kit matches the pins in ${settings.file} (kit ${pins.kit})`);

  if (/[,"]/u.test(appDir)) {
    throw new CliError(
      `the app directory ${appDir} contains a comma or a quote, which Docker cannot bind-mount; move the app to a path without them`,
    );
  }
  const state = stateDir(appDir);
  const secret = ensureKey(state);
  const next = join(state, 'runtime.next');
  const current = join(state, 'runtime');
  await writeGeneratedConfig(appDir, settings);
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
      `port ${port} on 127.0.0.1 is already in use by another program, so the runtime cannot be published there. Stop that program, or choose another port with "runtimePort" in ${settings.file}, then run this again.`,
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
        `port ${port} on 127.0.0.1 is already in use, so Docker could not publish the runtime there (${firstLine(run.stderr)}). Stop the program using it, or choose another port with "runtimePort" in ${settings.file}, then run this again.`,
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
  const { settings, appDir } = await settingsOf(io);
  const { config } = settings;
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
  if (!isHealthy(health)) throw new CliError('the dev runtime is not running', { code: 'EF0171' });
}

/** `eachform dev trust`: check a kit and record its pins in `eachform.json` (`dev.pins`). */
export async function devTrust(io: DevIo, options: DevOptions = {}): Promise<void> {
  const { settings, appDir } = await settingsOf(io, options.kit);
  const { config } = settings;
  const kitDir = resolve(appDir, options.kit ?? config.kit);
  const { pins, manifest } = await pinsForKit(kitDir);
  for (const id of config.fixtures) {
    if (pins.fixtures[id] === undefined)
      throw new CliError(`the kit has no fixture ${id}, which ${settings.file} uses`);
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
  if (pins.local === undefined) {
    io.stdout('  no local stack (eachform dev --local needs a kit built with it)');
  } else {
    io.stdout(`  local stack bundle ${pins.local.bundle}`);
    for (const [name, image] of Object.entries(pins.local.images))
      io.stdout(`    ${name} image ${image.id}, archive ${image.archive}`);
  }
  if (config.pins !== undefined && JSON.stringify(config.pins) === JSON.stringify(pins)) {
    io.stdout(`${settings.file} already pins this kit`);
    return;
  }
  const path = await writeDevPins(settings, appDir, pins);
  io.stdout(
    `${config.pins === undefined ? 'pinned' : 'replaced the pins with'} this kit in ${path}. Review the change and commit it.`,
  );
}

/** `eachform dev pin <eachform.local.json>`: pin a runtime config to its contract and manifests. */
export async function devPin(io: CommandIo, file: string): Promise<void> {
  const pinned = await pinLocalConfig(file);
  for (const line of pinLines(pinned)) io.stdout(line);
}

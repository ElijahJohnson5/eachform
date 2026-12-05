/**
 * `eachform dev --local` (ADR-0034): the whole Eachform stack on this machine, from the pinned
 * images in the dev kit, wired to the app. It checks the kit (SDK, runtime and local-stack pins),
 * loads the images Docker lacks, starts Postgres, SeaweedFS and management (web, queue worker,
 * scheduler) with compose, provisions the app's target with `eachform:seed-dev --app` (dev only,
 * see dev-local-seed.ts), starts the
 * build worker and a managed-mode runtime for the app's environment, links `eachform.json` to the
 * local Console, logs the CLI in, syncs the contract and catalog, and writes `.eachform/dev.env`
 * for the host (runtime connection and the Studio broker). `eachform dev down --local` stops it.
 */

import { mkdir, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { syncContract } from './check.ts';
import type { Invocation } from './cli-io.ts';
import type { CommandContext } from './commands.ts';
import { readConfig } from './config.ts';
import { confirmedQuietly } from './confirm.ts';
import { writeFileAtomic } from './dev-config.ts';
import { dockerPreflight, firstLine, samePlatform } from './dev-docker.ts';
import type { DevIo } from './dev-io.ts';
import {
  LOCAL_OWNER,
  LOCAL_PASSWORD,
  TOKEN_FILES,
  TOKEN_NAMES,
  parseSeed,
  plan,
  seedArgs,
} from './dev-local-seed.ts';
import type { Fetch, SeedTarget, Seeded, Stored, TokenName } from './dev-local-seed.ts';
import {
  compose,
  composeOrFail,
  dockerSocket,
  ensureKeys,
  ensureLocalImages,
  localStack,
  readSecretFile,
  writeComposeEnv,
  writeSecretFile,
} from './dev-local-stack.ts';
import type { LocalStack } from './dev-local-stack.ts';
import { readDevSettings } from './dev-project.ts';
import { KEY_ID, ensureKey, stateDir } from './dev-state.ts';
import { verifyLocal } from './devkit-local.ts';
import { readDevkitManifest, verifyInstalledSdk, verifyKit } from './devkit.ts';
import { CliError, printable } from './errors.ts';
import { DEFAULT_TIMEOUT_MS } from './http.ts';
import { loadProject, updateProject } from './project.ts';
import type { Project } from './project.ts';
import { clientFor, login } from './session.ts';

const CONTROL_PLANE = ['management', 'management-queue', 'management-scheduler'];
const RUNTIME_ACTIVE_TIMEOUT_MS = 60_000;

/** A step timer: prints `ok  <step> (<ms> ms)`. */
function stepper(io: DevIo): (label: string) => void {
  let last = io.now();
  return (label) => {
    const now = io.now();
    io.stdout(`ok  ${label} (${Math.round(now - last)} ms)`);
    last = now;
  };
}

/** Starts (or reuses) the control plane and waits until the Console answers. */
async function startControlPlane(io: DevIo, stack: LocalStack): Promise<void> {
  await composeOrFail(
    io,
    stack,
    ['up', '--detach', '--wait', '--wait-timeout', '240', ...CONTROL_PLANE],
    'starting Postgres, the object store and management',
    ['tls-init', 'postgres', 'migrate', 'management'],
  );
}

interface Credentials {
  readonly environmentId: string;
  readonly runtimeToken: string;
  readonly brokerToken: string;
  readonly cliToken: string;
  /** Whether a token the build worker or runtime reads was replaced (recreate them). */
  readonly replaced: boolean;
  /** The tokens `seed-dev` minted, or `undefined` when nothing was seeded (warm run). */
  readonly minted: readonly TokenName[] | undefined;
}

function stored(stack: LocalStack): Stored {
  const tokens: Partial<Record<TokenName, string>> = {};
  for (const name of TOKEN_NAMES) {
    const token = readSecretFile(stack.state, TOKEN_FILES[name]);
    if (token !== undefined) tokens[name] = token;
  }
  return { environmentId: readSecretFile(stack.state, 'environment-id'), tokens };
}

/** Runs `eachform:seed-dev` for the target, asking for `tokens`, and stores what it printed. */
async function seed(
  io: DevIo,
  stack: LocalStack,
  target: SeedTarget,
  tokens: readonly TokenName[],
): Promise<Seeded> {
  const output = await composeOrFail(
    io,
    stack,
    ['run', '--rm', '--no-deps', '--no-TTY', 'management', ...seedArgs(target, tokens)],
    `provisioning ${target.app}/${target.environment} in the local control plane (eachform:seed-dev)`,
    ['management'],
  );
  const seeded = parseSeed(output, tokens);
  for (const name of tokens) {
    const token = seeded.tokens[name];
    if (token !== undefined) writeSecretFile(stack.state, TOKEN_FILES[name], token);
  }
  writeSecretFile(stack.state, 'environment-id', seeded.environmentId);
  return seeded;
}

/**
 * The app, environment and tenant, and the credentials the stack and the app need: seeds only
 * when the control plane does not already match `.eachform/stack/` (see dev-local-seed.ts).
 */
async function credentials(
  io: DevIo,
  stack: LocalStack,
  target: SeedTarget,
  fetchFn: Fetch,
): Promise<Credentials> {
  const url = `http://127.0.0.1:${stack.consolePort}`;
  const before = stored(stack);
  const planned = await plan(fetchFn, url, target, before);
  let minted: TokenName[] | undefined;
  if (planned.seed) {
    const seeded = await seed(io, stack, target, planned.tokens);
    minted = [...planned.tokens];
    if (
      !planned.verified &&
      before.environmentId !== undefined &&
      seeded.environmentId !== before.environmentId
    ) {
      // The stored environment is gone (a reset database): its tokens and the worker's are too.
      const stale = (['runtime', 'studioBroker', 'buildWorker'] as const).filter(
        (name) => !planned.tokens.includes(name),
      );
      if (stale.length > 0) {
        await seed(io, stack, target, stale);
        minted.push(...stale);
      }
    }
  }
  const replaced = (minted ?? []).some((name) => name === 'runtime' || name === 'buildWorker');
  const after = stored(stack);
  const environmentId = after.environmentId;
  const { runtime, studioBroker, cli } = after.tokens;
  if (
    environmentId === undefined ||
    runtime === undefined ||
    studioBroker === undefined ||
    cli === undefined
  ) {
    throw new CliError(`the local stack state in ${stack.state} is incomplete after seeding`, {
      code: 'EF0406',
      fix: 'Run `eachform dev down --local --purge`, then `eachform dev --local` again.',
    });
  }
  return {
    environmentId,
    runtimeToken: runtime,
    brokerToken: studioBroker,
    cliToken: cli,
    replaced,
    minted,
  };
}

/** Polls the runtime's health until `done` holds. */
async function waitHealth(
  io: DevIo,
  url: string,
  done: (health: unknown) => boolean,
  what: string,
): Promise<void> {
  const deadline = io.now() + RUNTIME_ACTIVE_TIMEOUT_MS;
  let last: unknown;
  while (io.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling
    last = await io.getJson(`${url}/v1/health`, 2000);
    if (done(last)) return;
    // oxlint-disable-next-line no-await-in-loop -- polling
    await io.sleep(250);
  }
  throw new CliError(
    `the local runtime ${what} within ${RUNTIME_ACTIVE_TIMEOUT_MS / 1000} s (last health: ${JSON.stringify(last) ?? 'no answer'})`,
    { code: 'EF0406' },
  );
}

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;

const waitAnswering = (io: DevIo, url: string): Promise<void> =>
  waitHealth(io, url, (health) => field(health, 'status') === 'ok', 'did not answer');

/** Until the runtime has activated the environment's signed snapshot (after the contract sync). */
const waitActive = (io: DevIo, url: string): Promise<void> =>
  waitHealth(
    io,
    url,
    (health) => field(health, 'state') === 'active',
    'did not activate a snapshot',
  );

/** Fails when a long-running service of the stack is not running (it exited or restarts). */
async function requireRunning(io: DevIo, stack: LocalStack, service: string): Promise<void> {
  const ps = await compose(io, stack, ['ps', '--status', 'running', '--services']);
  if (ps.code === 0 && ps.stdout.split('\n').some((line) => line.trim() === service)) return;
  const logs = await compose(io, stack, ['logs', '--no-color', '--tail', '20', service]);
  for (const line of logs.stdout.split('\n').filter((l) => l.trim() !== '')) {
    io.stderr(`  ${printable(line, 400)}`);
  }
  throw new CliError(
    `the local ${service} is not running (docker compose -p ${stack.project} logs ${service})`,
    {
      code: 'EF0406',
    },
  );
}

/** Logs the CLI in to the local Console unless that would replace another login without a yes. */
async function loginLocally(invocation: Invocation, url: string, token: string): Promise<boolean> {
  const { io, context, values } = invocation;
  const config = readConfig(io);
  if (config.apiUrl !== undefined && config.apiUrl !== url && config.token !== undefined) {
    const yes = await confirmedQuietly(
      context,
      values,
      `You are logged in to ${config.apiUrl}. Replace that login with the local control plane ${url}?`,
    );
    if (!yes) return false;
  }
  await login({ ...io, env: { ...io.env, EACHFORM_API_URL: url, EACHFORM_TOKEN: token } }, {});
  return true;
}

/**
 * `.eachform/dev.env` for the host: origin, runtime connection, the Studio broker and the target
 * it reports guard rollouts for.
 */
function writeHostEnv(
  appDir: string,
  target: SeedTarget,
  origin: string,
  stack: LocalStack,
  secret: string,
  broker: string,
): string {
  const path = `${stateDir(appDir)}/dev.env`;
  writeFileAtomic(
    path,
    [
      '# Written by `eachform dev --local` for this checkout: local development settings and credentials.',
      '# Do not commit or share. Start the host with: node --env-file=.eachform/dev.env <server>',
      `APP_ORIGIN=${origin}`,
      `EACHFORM_RUNTIME_URL=http://127.0.0.1:${stack.runtimePort}`,
      `EACHFORM_RUNTIME_KEY_ID=${KEY_ID}`,
      `EACHFORM_RUNTIME_SECRET=${secret}`,
      `EACHFORM_STUDIO_URL=http://127.0.0.1:${stack.consolePort}`,
      `EACHFORM_STUDIO_BROKER_TOKEN=${broker}`,
      '# The broker may also report guard rollouts (guardRolloutReporterFromEnv).',
      `EACHFORM_APP=${target.app}`,
      `EACHFORM_ENVIRONMENT=${target.environment}`,
      '',
    ].join('\n'),
    0o600,
  );
  return path;
}

/** `eachform dev --local`, after the contract export. */
export async function devLocal(
  invocation: Invocation,
  project: Project,
  io: DevIo,
  fetchFn: Fetch = fetch,
): Promise<void> {
  const { values, context } = invocation;
  const step = stepper(io);
  const app = project.file.app;
  const environment = project.file.environment ?? 'development';
  if (app === undefined) {
    throw new CliError(`${project.path} names no app`, {
      code: 'EF0161',
      fix: 'Set "app" in eachform.json (eachform init --apply --app <slug>); --local creates it in the local Console.',
    });
  }
  const settings = await readDevSettings(
    project.root,
    invocation.io.env,
    typeof values['kit'] === 'string' ? values['kit'] : undefined,
  );
  const { config } = settings;
  if (config.pins === undefined) {
    throw new CliError(`${project.path} pins no dev kit yet`, { code: 'EF0402' });
  }
  const pins = config.pins;
  if (pins.local === undefined) {
    throw new CliError(`${project.path} pins no local stack for the kit at ${config.kit}`, {
      code: 'EF0405',
      fix: 'Use a kit built with the local stack (`mise run devkit:pack`), then run `eachform dev trust` and commit eachform.json.',
    });
  }
  const kitDir = settings.config.kit.startsWith('/')
    ? settings.config.kit
    : `${project.root}/${settings.config.kit}`;
  const platform = await dockerPreflight(io);
  const kit = await verifyKit(kitDir, pins, []);
  if (!samePlatform(kit.image.platform, platform)) {
    throw new CliError(
      `the kit's images are for ${kit.image.platform}, but Docker runs ${platform} containers`,
    );
  }
  await verifyInstalledSdk(project.root, kit);
  const local = await verifyLocal(kitDir, await readDevkitManifest(kitDir), pins.local);
  step(
    `kit matches the pins in ${relative(project.root, project.path)} (kit ${pins.kit}, local stack ${pins.local.bundle.slice(0, 19)}…)`,
  );

  const stack = localStack(project.root, local, config.runtimePort, invocation.io.env);
  const images = await ensureLocalImages(io, local, pins.local, step);
  const secret = ensureKey(stateDir(project.root));
  const socket = dockerSocket(invocation.io.env);
  const composeSettings = {
    images,
    runtimeKey: `${KEY_ID}:${secret}`,
    dockerGid: socket.gid,
    dockerSocket: socket.path,
  };
  const environmentBefore = readSecretFile(stack.state, 'environment-id');
  writeComposeEnv(stack, {
    ...composeSettings,
    ...(environmentBefore === undefined ? {} : { environmentId: environmentBefore }),
  });
  if (await ensureKeys(io, stack, images.management))
    step("generated the stack's SLH-DSA dev signing keys");
  await startControlPlane(io, stack);
  const url = `http://127.0.0.1:${stack.consolePort}`;
  step(
    `control plane healthy: Postgres (TLS 1.3), object store, management web, queue, scheduler (${url})`,
  );

  const target = { app, environment, tenant: project.file.dev?.tenant };
  const creds = await credentials(io, stack, target, fetchFn);
  const provisioned = `${app}/${environment}${target.tenant === undefined ? '' : `, tenant ${target.tenant} (Studio on)`}`;
  step(
    creds.minted === undefined
      ? `already provisioned: ${provisioned}; credentials in ${relative(project.root, stack.state)}/ still valid`
      : `provisioned with eachform:seed-dev: ${provisioned}; ${creds.minted.length === 0 ? 'no new tokens' : `new ${creds.minted.join(', ')} token(s)`} in ${relative(project.root, stack.state)}/`,
  );

  writeComposeEnv(stack, { ...composeSettings, environmentId: creds.environmentId });
  if (environmentBefore !== undefined && environmentBefore !== creds.environmentId) {
    // Another environment (a new link, or a reset database): the runtime's last-known-good
    // snapshot is the old environment's, whose generations collide with the new one's. Stop the
    // runtime and empty its cache so it starts from the new environment's first snapshot.
    await composeOrFail(io, stack, ['rm', '--stop', '--force', 'runtime'], 'stopping the runtime', [
      'runtime',
    ]);
    const cache = join(stack.state, 'runtime-cache');
    await rm(cache, { recursive: true, force: true });
    await mkdir(cache, { recursive: true, mode: 0o700 });
    step(`environment changed: cleared the runtime cache of ${environmentBefore.slice(0, 8)}…`);
  }
  // The build worker needs the token seed-dev printed and the runtime the environment id, so
  // both start after the seed, in one `up` (every `up` re-runs the one-shot TLS and migrate
  // services they depend on). The runtime's container health stays "unhealthy" until a snapshot
  // is active (after the contract sync below), so compose does not wait; its API answers before
  // that. No `--no-deps`: a container created with it never matches its config again and is
  // recreated on every run. A replaced token file is a new inode the running container does not
  // see (a bind mount), so then both are recreated.
  await composeOrFail(
    io,
    stack,
    ['up', '--detach', ...(creds.replaced ? ['--force-recreate'] : []), 'build-worker', 'runtime'],
    'starting the build worker and the runtime',
    ['build-worker', 'runtime'],
  );
  await waitAnswering(io, `http://127.0.0.1:${stack.runtimePort}`);
  await requireRunning(io, stack, 'build-worker');
  step(`build worker and runtime up (runtime on 127.0.0.1:${stack.runtimePort}, managed mode)`);

  if (project.file.apiUrl !== url) {
    updateProject(project.root, { app, environment, apiUrl: url });
    context.stdout(
      `linked ${relative(process.cwd(), project.path) || project.path} to ${app}/${environment} on ${url}`,
    );
  }
  const loggedIn = await loginLocally(invocation, url, creds.cliToken);
  const linked = loadProject(project.root) ?? project;
  const localIo = {
    ...invocation.io,
    env: { ...invocation.io.env, EACHFORM_API_URL: url, EACHFORM_TOKEN: creds.cliToken },
  };
  const localContext: CommandContext = {
    ...localIo,
    client: clientFor(localIo, {}, DEFAULT_TIMEOUT_MS, linked),
    json: false,
  };
  const synced = await syncContract(
    { ...invocation, io: localIo, project: linked, context: localContext },
    linked,
    { app, environment },
    async () => {},
  );
  step(
    `contract ${synced.contract} and catalog ${synced.catalog ?? '(none)'} active in ${app}/${environment}`,
  );
  await waitActive(io, `http://127.0.0.1:${stack.runtimePort}`);
  step('runtime synced the signed snapshot (state active)');

  const origin = project.file.origin ?? 'http://localhost:3000';
  const envFile = writeHostEnv(project.root, target, origin, stack, secret, creds.brokerToken);
  const studioPath = project.file.dev?.studioPath ?? '/studio';
  for (const line of [
    `host settings written to ${relative(project.root, envFile)} (runtime, Studio broker; mode 0600)`,
    '',
    `Console:  ${url}  (${LOCAL_OWNER}, password "${LOCAL_PASSWORD}": a public dev password, local stack only)`,
    `App:      ${origin}  (start it with the settings: node --env-file=.eachform/dev.env <your server>)`,
    `Studio:   ${origin}${studioPath}  (as a user your resolveUser returns with role admin${target.tenant === undefined ? '' : `, tenant ${target.tenant}`})`,
    ...(target.tenant === undefined
      ? [
          'Tenant:   set "dev.tenant" in eachform.json to your own tenant id, then run this again (Studio needs it mapped)',
        ]
      : []),
    `CLI:      ${loggedIn ? `logged in to ${url}` : `not logged in (kept your other login); export EACHFORM_API_URL=${url} and EACHFORM_TOKEN from .eachform/stack/cli-token`}`,
    'Stop:     eachform dev down --local   (--purge also deletes the data and .eachform/stack)',
    'Then:     eachform doctor',
  ]) {
    context.stdout(line);
  }
}

/** `eachform dev down --local [--purge]`: stops the stack (and deletes its data with --purge). */
export async function devLocalDown(io: DevIo, appDir: string, purge: boolean): Promise<void> {
  await dockerPreflight(io);
  const stack = localStack(appDir, { compose: '', composeDir: '' }, 0, {});
  const args = ['down', '--remove-orphans', ...(purge ? ['--volumes'] : [])];
  // `down` needs no compose file: the project's containers carry its name.
  const result = await io.exec(
    'docker',
    ['compose', '--project-name', stack.project, ...args],
    300_000,
  );
  if (result.code !== 0) {
    throw new CliError(`docker compose down failed: ${firstLine(result.stderr || result.stdout)}`, {
      code: 'EF0406',
    });
  }
  io.stdout(
    `stopped the local stack ${stack.project}${purge ? ' and deleted its volumes' : ' (data kept)'}`,
  );
  if (purge) {
    await rm(stack.state, { recursive: true, force: true });
    io.stdout('deleted .eachform/stack (keys, tokens, secrets, runtime cache)');
  }
}

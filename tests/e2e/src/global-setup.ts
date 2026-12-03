// Starts the stack the exit-gate tests run against:
//
// - Postgres: the reference app's test database (DATABASE_URL, must end in `_test`), reset and
//   migrated here; each test reseeds it.
// - The real runtime sidecar with the app's local installation config (target/refapp-runtime:
//   tenant-a has installation-compliance, tenant-b nothing), as a process
//   (E2E_RUNTIME=process, the default: target/debug/adaptive-runtime) or as the compose service
//   (E2E_RUNTIME=compose: the adaptive-runtime:dev image, as in CI).
// - Three `next start` servers of the built app: `app` signs with the runtime's key,
//   `badKeyApp` with a wrong secret, `downApp` points at a port nobody listens on.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

import type { TestProject } from 'vitest/node';

import { setup as resetDatabase } from '../../../apps/reference-field-service/src/test/global-setup.ts';
import type { E2eEnv, RuntimeControl } from './env.ts';
import { composeArgs, run } from './processes.ts';

export const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const APP_DIR = `${REPO}apps/reference-field-service`;
const CONFIG = `${REPO}target/refapp-runtime/adaptive.local.json`;

const children: ChildProcess[] = [];
let control: RuntimeControl | undefined;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

async function waitFor(url: string, what: string, ok: (r: Response) => Promise<boolean>) {
  const deadline = Date.now() + 120_000;
  let last = '';
  while (Date.now() < deadline) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- polling
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      // oxlint-disable-next-line no-await-in-loop -- polling
      if (await ok(response)) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${what} did not become ready at ${url}: ${last}`);
}

function start(name: string, command: string, args: string[], env: NodeJS.ProcessEnv, cwd = REPO) {
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = (chunk: Buffer) => {
    if (process.env['E2E_VERBOSE'] === '1') process.stderr.write(`[${name}] ${chunk.toString()}`);
  };
  child.stdout?.on('data', log);
  child.stderr?.on('data', log);
  children.push(child);
  return child;
}

async function startRuntime(port: number, keys: string): Promise<RuntimeControl> {
  if (process.env['E2E_RUNTIME'] === 'compose') {
    const env = {
      ...process.env,
      ADAPTIVE_RUNTIME_KEYS: keys,
      RUNTIME_PORT: String(port),
      ADAPTIVE_RUNTIME_CONFIG_DIR: '../target/refapp-runtime',
    };
    await run('docker', [...composeArgs, 'up', '-d', '--wait', '--force-recreate', 'runtime'], env);
    return { kind: 'compose', env: { RUNTIME_PORT: String(port), ADAPTIVE_RUNTIME_KEYS: keys } };
  }
  const binary = `${REPO}target/debug/adaptive-runtime`;
  const child = start(
    'runtime',
    binary,
    ['serve', '--config', CONFIG, '--listen', `127.0.0.1:${port}`],
    { PATH: process.env['PATH'] ?? '', ADAPTIVE_RUNTIME_KEYS: keys },
  );
  if (child.pid === undefined) throw new Error(`could not start ${binary}`);
  return { kind: 'process', pid: child.pid };
}

export async function setup(project: TestProject): Promise<void> {
  const databaseUrl = process.env['DATABASE_URL'] ?? '';
  await resetDatabase();

  const [runtimePort, appPort, badKeyPort, downPort, deadPort] = await Promise.all(
    Array.from({ length: 5 }, freePort),
  );
  const keyId = 'e2e-1';
  const secret = randomBytes(32).toString('hex');
  control = await startRuntime(runtimePort ?? 0, `${keyId}:${secret}`);
  const runtimeUrl = `http://127.0.0.1:${runtimePort}`;
  await waitFor(`${runtimeUrl}/v1/health`, 'runtime', async (r) => {
    const health: unknown = await r.json();
    return typeof health === 'object' && health !== null && 'installationState' in health
      ? health.installationState === 'known'
      : false;
  });

  const nextBin = `${APP_DIR}/node_modules/next/dist/bin/next`;
  const appEnv = (port: number, url: string, appSecret: string): NodeJS.ProcessEnv => ({
    ...process.env,
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    DATABASE_URL: databaseUrl,
    PORT: String(port),
    // The slot route accepts only the app's exact public origin (allowedOrigins).
    APP_ORIGIN: `http://localhost:${port}`,
    ADAPTIVE_RUNTIME_URL: url,
    ADAPTIVE_RUNTIME_KEY_ID: keyId,
    ADAPTIVE_RUNTIME_SECRET: appSecret,
  });
  const apps = {
    app: appEnv(appPort ?? 0, runtimeUrl, secret),
    badKeyApp: appEnv(badKeyPort ?? 0, runtimeUrl, randomBytes(32).toString('hex')),
    downApp: appEnv(downPort ?? 0, `http://127.0.0.1:${deadPort}`, secret),
  };
  for (const [name, env] of Object.entries(apps)) {
    start(name, process.execPath, [nextBin, 'start', '-p', env['PORT'] ?? ''], env, APP_DIR);
  }
  const urls = {
    app: `http://localhost:${appPort}`,
    badKeyApp: `http://localhost:${badKeyPort}`,
    downApp: `http://localhost:${downPort}`,
  };
  await Promise.all(
    Object.entries(urls).map(([name, url]) =>
      waitFor(`${url}/login`, name, async (r) => r.status === 200),
    ),
  );

  const env: E2eEnv = {
    ...urls,
    databaseUrl,
    runtimeUrl,
    deadRuntimeUrl: `http://127.0.0.1:${deadPort}`,
    runtimeKey: { id: keyId, secret },
    runtimeControl: control,
  };
  project.provide('e2e', env);
}

export async function teardown(): Promise<void> {
  // A test that paused the runtime and failed before resuming it leaves it stopped.
  if (control?.kind === 'process') process.kill(control.pid, 'SIGCONT');
  for (const child of children) child.kill('SIGTERM');
  if (control?.kind === 'compose') {
    // Stopped, not removed, so CI can still dump its logs after a failure.
    await run('docker', [...composeArgs, 'stop', 'runtime'], { ...process.env, ...control.env });
  }
}

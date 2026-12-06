// The regions suite's own stack (ADR-0031): a runtime process with its own local config
// (target/region-runtime: the reference contract and the bundles built from the layout plans in
// fixture.ts, installations chosen per test and applied with SIGHUP) and a `next start` of the built reference app pointed at it,
// next to the shared e2e stack, which stays untouched (tenant-a there has no layout).
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

import { writeFixtureBundles } from './fixture.ts';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const APP_DIR = `${REPO}apps/reference-field-service`;
const DIR = `${REPO}target/region-runtime`;
const CONFIG = `${DIR}/eachform.local.json`;
const RUNTIME_BINARY = `${REPO}target/debug/eachform-runtime`;

export interface RegionInstallation {
  readonly tenantId: string;
  readonly feature: 'job-workbench' | 'photo-review';
}

export interface RegionStack {
  /** The app's origin (`http://localhost:<port>`). */
  readonly app: string;
  /** Applies these installations (and only these) and waits for the runtime to load them. */
  install(installations: readonly RegionInstallation[]): Promise<void>;
  /** Writes installations the runtime must refuse and signals it (nothing to wait for). */
  refuse(installations: readonly RegionInstallation[]): Promise<void>;
  close(): void;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

async function poll(what: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 120_000;
  let last = '';
  while (Date.now() < deadline) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- polling
      if (await check()) return;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${what} not ready: ${last}`);
}

function start(name: string, command: string, args: string[], env: NodeJS.ProcessEnv, cwd = REPO) {
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = (chunk: Buffer) => {
    if (process.env['E2E_VERBOSE'] === '1') process.stderr.write(`[${name}] ${chunk.toString()}`);
  };
  child.stdout?.on('data', log);
  child.stderr?.on('data', log);
  return child;
}

async function writeConfig(generation: number, installations: readonly RegionInstallation[]) {
  const config = {
    protocol: 1,
    appId: 'fieldservice',
    environment: 'development',
    generation,
    contract: 'contracts/fieldservice.contract.json',
    features: {
      'job-workbench': { bundle: 'features/job-workbench' },
      'photo-review': { bundle: 'features/photo-review' },
    },
    installations: installations.map(({ tenantId, feature }) => ({
      tenantId,
      feature,
      grants: ['jobs.read'],
      ...(feature === 'job-workbench'
        ? { collections: ['equipment'], collectionOperations: { equipment: ['read', 'list'] } }
        : {}),
    })),
  };
  await writeFile(CONFIG, `${JSON.stringify(config, null, 2)}\n`);
}

/** Starts the region stack against the e2e database, with no installation at first. */
export async function startRegionStack(databaseUrl: string): Promise<RegionStack> {
  if (!process.env['PATH']) throw new Error('PATH is not set');
  await rm(DIR, { recursive: true, force: true });
  await mkdir(`${DIR}/contracts`, { recursive: true });
  await copyFile(
    `${APP_DIR}/eachform/contracts/fieldservice.contract.json`,
    `${DIR}/contracts/fieldservice.contract.json`,
  );
  await writeFixtureBundles(DIR);
  let generation = 1;
  await writeConfig(generation, []);

  const [runtimePort, appPort] = await Promise.all([freePort(), freePort()]);
  const keyId = 'region-e2e';
  const secret = randomBytes(32).toString('hex');
  const runtimeUrl = `http://127.0.0.1:${runtimePort}`;
  const children: ChildProcess[] = [];
  const runtime = start(
    'region-runtime',
    RUNTIME_BINARY,
    ['serve', '--config', CONFIG, '--listen', `127.0.0.1:${runtimePort}`],
    { PATH: process.env['PATH'], EACHFORM_RUNTIME_KEYS: `${keyId}:${secret}` },
  );
  children.push(runtime);
  const health = async (): Promise<number | undefined> => {
    const response = await fetch(`${runtimeUrl}/v1/health`, { signal: AbortSignal.timeout(2000) });
    const body: unknown = await response.json();
    return typeof body === 'object' && body !== null && 'generation' in body
      ? Number(body.generation)
      : undefined;
  };
  await poll('region runtime', async () => (await health()) === generation);

  const app = `http://localhost:${appPort}`;
  children.push(
    start(
      'region-app',
      process.execPath,
      [`${APP_DIR}/node_modules/next/dist/bin/next`, 'start', '-p', String(appPort)],
      {
        ...process.env,
        NODE_ENV: 'production',
        NEXT_TELEMETRY_DISABLED: '1',
        DATABASE_URL: databaseUrl,
        PORT: String(appPort),
        APP_ORIGIN: app,
        EACHFORM_RUNTIME_URL: runtimeUrl,
        EACHFORM_RUNTIME_KEY_ID: keyId,
        EACHFORM_RUNTIME_SECRET: secret,
      },
      APP_DIR,
    ),
  );
  await poll('region app', async () => (await fetch(`${app}/login`)).status === 200);

  return {
    app,
    async install(installations) {
      generation += 1;
      await writeConfig(generation, installations);
      runtime.kill('SIGHUP');
      const expected = generation;
      await poll('runtime reload', async () => (await health()) === expected);
    },
    async refuse(installations) {
      generation += 1;
      await writeConfig(generation, installations);
      runtime.kill('SIGHUP');
    },
    close() {
      for (const child of children) child.kill('SIGTERM');
    },
  };
}

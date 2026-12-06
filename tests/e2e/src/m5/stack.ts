// The M5′ frozen stack: the managed-mode stack (management web, queue and scheduler, build worker,
// runtime syncing signed snapshots, the built reference app with Studio as a drawer and as a
// page) on a fresh control database and a fresh app database, with the provider's one-time setup
// done before the freeze (setup.ts). Used by `scripts/m5.sh up` (the owner's run) and by the
// rehearsal e2e (`m5-rehearsal.e2e.ts`), which drives the same stack with the scripted model.
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';

import { postgresTlsConfig } from '@eachform/server/tls';
import { Client } from 'pg';
import type { Browser } from 'playwright';

import {
  APP,
  capture,
  ENVIRONMENT,
  MANAGEMENT_PASSWORD,
  MANAGEMENT_USERS,
  ManagedStack,
  ORG,
  recreateDatabase,
  REPO,
  withDatabase,
  type RunResult,
} from '../managed/stack.ts';
import type { ModelChoice } from './model.ts';
import { modelEnv } from './model.ts';

export const APP_ENV = ['--app', APP, '--env', ENVIRONMENT] as const;
export const ENV_PATH = `/orgs/${ORG}/apps/${APP}/environments/${ENVIRONMENT}`;
export const TENANTS = ['tenant-a', 'tenant-b'] as const;

export interface M5StackOptions {
  /** State directory (logs, secrets, runtime cache, stack.json). */
  readonly dir: string;
  /** A database the admin URL's role may drop and create. */
  readonly controlDatabase: string;
  /** Postgres URL of a role with CREATEDB (the `eachform_control_test` role), any database. */
  readonly controlAdminUrl: string;
  /** The app database URL; its name must end in `_test` (it is reset). */
  readonly appDatabaseUrl: string;
  readonly ports?: { readonly management: number; readonly runtime: number; readonly app: number };
  readonly model: ModelChoice;
  /** Keep both databases and the state directory (resume a run). */
  readonly resume?: boolean;
  readonly echo?: boolean;
}

/** What `scripts/m5.sh` subcommands need about a running stack (no secrets: paths to them). */
export interface StackFile {
  readonly stack: 1;
  readonly managementUrl: string;
  readonly runtimeUrl: string;
  readonly appUrl: string;
  readonly controlDatabase: string;
  readonly appDatabase: string;
  readonly environmentId: string;
  readonly tokenFiles: { readonly engineer: string; readonly publisher: string };
  readonly startedAt: string;
}

export type Cli = (as: 'engineer' | 'publisher', ...args: string[]) => Promise<JsonObject>;
export type JsonObject = Readonly<Record<string, unknown>>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function prop(value: unknown, ...path: (string | number)[]): unknown {
  let at = value;
  for (const key of path) {
    at =
      Array.isArray(at) && typeof key === 'number' ? at[key] : isObject(at) ? at[key] : undefined;
  }
  return at;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

/** Empties the app database and applies the reference app's migrations and demo seed. */
async function resetAppDatabase(url: string): Promise<void> {
  const database = new URL(url).pathname.slice(1);
  if (!database.endsWith('_test')) {
    throw new Error(`refusing to reset app database "${database}": its name must end in _test`);
  }
  const client = new Client(postgresTlsConfig(url));
  await client.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS public CASCADE');
    await client.query('DROP SCHEMA IF EXISTS eachform CASCADE');
    await client.query('CREATE SCHEMA public');
  } finally {
    await client.end();
  }
  const env = {
    PATH: process.env['PATH'] ?? '',
    DATABASE_URL: url,
    PGSSLROOTCERT: process.env['PGSSLROOTCERT'] ?? '',
  };
  for (const script of ['migrate', 'seed']) {
    // oxlint-disable-next-line no-await-in-loop -- migrate, then seed
    const result = await capture(
      process.execPath,
      ['--conditions=react-server', `src/scripts/${script}.ts`],
      env,
      `${REPO}apps/reference-field-service`,
    );
    if (result.code !== 0)
      throw new Error(`app db ${script} failed:\n${result.stderr}${result.stdout}`);
  }
}

/** Signs the Console owner in; returns the page (close its context when done). */
export async function consolePage(browser: Browser, managementUrl: string) {
  const context = await browser.newContext({ baseURL: managementUrl });
  const owner = await context.newPage();
  await owner.goto('/login');
  await owner.getByLabel('Email').fill(MANAGEMENT_USERS.owner);
  await owner.getByLabel('Password').fill(MANAGEMENT_PASSWORD);
  await owner.getByRole('button', { name: 'Sign in' }).click();
  await owner.waitForURL('**/dashboard');
  return owner;
}

/** Issues the Studio broker credential and turns Studio on for both tenants, in the Console. */
async function connectStudio(browser: Browser, managementUrl: string): Promise<string> {
  const owner = await consolePage(browser, managementUrl);
  await owner.goto(`${ENV_PATH}/credentials`);
  await owner.getByLabel('Name').fill('fieldops-studio');
  await owner.getByLabel('Issue a Studio broker credential').check();
  await owner.getByRole('button', { name: 'Issue credential' }).click();
  const token = owner.getByLabel('credential', { exact: true });
  await token.waitFor();
  const issued = (await token.textContent())?.trim() ?? '';
  for (const tenant of TENANTS) {
    // oxlint-disable-next-line no-await-in-loop -- one Console page, one tenant at a time
    await owner.goto(ENV_PATH);
    const item = owner
      .getByRole('listitem')
      .filter({ has: owner.locator('code').getByText(tenant, { exact: true }) });
    const enable = item.getByRole('button', { name: 'Enable Studio' });
    // oxlint-disable-next-line no-await-in-loop -- one tenant at a time
    await enable.or(item.getByRole('button', { name: 'Disable Studio' })).waitFor();
    // A resumed run has Studio on already.
    // oxlint-disable-next-line no-await-in-loop -- one tenant at a time
    if ((await enable.count()) > 0) await enable.click();
    // oxlint-disable-next-line no-await-in-loop -- one tenant at a time
    await item.getByRole('button', { name: 'Disable Studio' }).waitFor();
  }
  await owner.context().close();
  if (issued === '') throw new Error('the Console issued no Studio broker credential');
  return issued;
}

export interface M5Stack {
  readonly stack: ManagedStack;
  readonly cli: Cli;
  readonly file: StackFile;
  stop(): Promise<void>;
}

/** Brings the frozen stack up (databases fresh unless `resume`). Provider setup is separate. */
export async function startM5Stack(browser: Browser, options: M5StackOptions): Promise<M5Stack> {
  const appEnv = modelEnv(options.model);
  if (!options.resume) {
    rmSync(options.dir, { recursive: true, force: true });
    await resetAppDatabase(options.appDatabaseUrl);
    await recreateDatabase(options.controlAdminUrl, options.controlDatabase);
  }
  mkdirSync(options.dir, { recursive: true });
  const ports = options.ports ?? {
    management: await freePort(),
    runtime: await freePort(),
    app: await freePort(),
  };
  const stack = new ManagedStack({
    dir: options.dir,
    controlDatabaseUrl: withDatabase(options.controlAdminUrl, options.controlDatabase),
    appDatabaseUrl: options.appDatabaseUrl,
    ports,
    runtimeKey: { id: 'm5-1', secret: randomBytes(32).toString('hex') },
    pollIntervalSeconds: 1,
    leaseSeconds: 86_400,
    echo: options.echo ?? false,
  });
  const seeded = await stack.prepare();
  await stack.startManagement();
  stack.startBuildWorker();
  await stack.startRuntime({ killSwitch: false });
  const broker = await connectStudio(browser, stack.managementUrl);
  await stack.startApp(
    { EACHFORM_STUDIO_URL: stack.managementUrl, EACHFORM_STUDIO_BROKER_TOKEN: broker, ...appEnv },
    { installationIndex: false },
  );
  const cli: Cli = async (as, ...args) => parsed(await stack.cli(as, args), args);
  const file: StackFile = {
    stack: 1,
    managementUrl: stack.managementUrl,
    runtimeUrl: stack.runtimeUrl,
    appUrl: stack.appUrl,
    controlDatabase: options.controlDatabase,
    appDatabase: new URL(options.appDatabaseUrl).pathname.slice(1),
    environmentId: seeded.environmentId,
    tokenFiles: { engineer: seeded.tokenFiles.engineer, publisher: seeded.tokenFiles.publisher },
    startedAt: new Date().toISOString(),
  };
  writeFileSync(`${options.dir}/stack.json`, `${JSON.stringify(file, null, 2)}\n`);
  return { stack, cli, file, stop: () => stack.stopAll() };
}

/** `--json` output of a CLI run, or an error with what it printed. */
export function parsed(result: RunResult, args: readonly string[]): JsonObject {
  if (result.code !== 0) {
    throw new Error(
      `eachform ${args.join(' ')} exited ${result.code}:\n${result.stderr}${result.stdout}`,
    );
  }
  const value: unknown = JSON.parse(result.stdout);
  if (!isObject(value)) throw new Error(`eachform ${args.join(' ')} printed ${result.stdout}`);
  return value;
}

/** The runtime's active generation (0 before the first). */
export async function generation(runtimeUrl: string): Promise<number> {
  const response = await fetch(`${runtimeUrl}/v1/health`, { signal: AbortSignal.timeout(5000) });
  const body: unknown = await response.json();
  const value = prop(body, 'generation');
  return prop(body, 'state') === 'active' && typeof value === 'number' ? value : 0;
}

/** Polls until the runtime runs a generation above `above` (a "not hung" ceiling). */
export async function nextGeneration(runtimeUrl: string, above: number): Promise<number> {
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling
    const now = await generation(runtimeUrl).catch(() => 0);
    if (now > above) return now;
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`timed out waiting for runtime generation > ${above}`);
}

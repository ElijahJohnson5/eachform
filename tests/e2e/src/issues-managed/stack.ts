// M3 slice 2 managed suite: its stack (own control database, no guard infrastructure, like
// slice 1) and the managed publish path for a plan feature: plan build → feature push → build →
// approve by digest → install with grants and record operations. Shared by the entry file
// (../issues-managed.e2e.ts) and its scenario modules.
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';

import { closeDb, getDb } from '../../../../apps/reference-field-service/src/server/db/client.ts';
import { seed } from '../../../../apps/reference-field-service/src/server/db/seed.ts';
import { setup as resetAppDatabase } from '../../../../apps/reference-field-service/src/test/global-setup.ts';
import {
  APP,
  capture,
  ENVIRONMENT,
  ManagedStack,
  recreateDatabase,
  REPO,
  TRUST_ROOT,
  withDatabase,
} from '../managed/stack.ts';

const STATE = `${REPO}target/e2e-managed-issues`;
const CONTROL_DATABASE = 'eachform_control_e2e_issues';
const FIELDOPS = `${REPO}apps/reference-field-service/eachform`;
export const APP_ENV = ['--app', APP, '--env', ENVIRONMENT];
/** The grants the issue feature is installed with (tenant A and tenant B). */
export const ISSUE_GRANTS = ['jobs.read', 'jobs.notes.write'] as const;
export const ISSUE_OPERATIONS = 'issues=create,list,read,update,transition';

let current: ManagedStack | undefined;

/** The running stack (after {@link startStack}). */
export function stack(): ManagedStack {
  if (!current) throw new Error('the managed stack is not started');
  return current;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

/** Management, build worker, runtime (no kill switch) and app (no installation index). */
export async function startStack(): Promise<void> {
  const adminUrl = process.env['E2E_CONTROL_ADMIN_URL'];
  const appDatabaseUrl = process.env['DATABASE_URL'];
  if (!adminUrl || !appDatabaseUrl) {
    throw new Error(
      'E2E_CONTROL_ADMIN_URL and DATABASE_URL are not set: run `mise run e2e:managed`',
    );
  }
  rmSync(STATE, { recursive: true, force: true });
  await resetAppDatabase();
  await seed(getDb());
  await recreateDatabase(adminUrl, CONTROL_DATABASE);
  const [management, runtime, app] = await Promise.all([freePort(), freePort(), freePort()]);
  current = new ManagedStack({
    dir: STATE,
    controlDatabaseUrl: withDatabase(adminUrl, CONTROL_DATABASE),
    appDatabaseUrl,
    ports: { management, runtime, app },
    runtimeKey: { id: 'm3-issues-1', secret: randomBytes(32).toString('hex') },
    pollIntervalSeconds: 1,
    leaseSeconds: 86_400,
    echo: process.env['E2E_VERBOSE'] === '1',
  });
  await current.prepare();
  await current.startManagement();
  current.startBuildWorker();
  await current.startRuntime({ killSwitch: false });
  await current.startApp({}, { installationIndex: false });
}

export async function stopStack(): Promise<void> {
  await current?.stopAll();
  await closeDb();
}

type JsonObject = Readonly<Record<string, unknown>>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function prop(value: unknown, ...path: string[]): unknown {
  let at = value;
  for (const key of path) at = isObject(at) ? at[key] : undefined;
  return at;
}

/** Polls `check` until it returns a value (not undefined); a generous "not hung" ceiling. */
export async function eventually<T>(
  what: string,
  check: () => Promise<T | undefined>,
  timeoutMs = 240_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- polling
      const value = await check();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const why = last instanceof Error ? `: ${last.message}` : '';
  throw new Error(`timed out waiting for ${what}${why}`);
}

/** Runs the `eachform` CLI as `as` and parses its `--json` output. */
export async function eachform(
  as: 'engineer' | 'publisher',
  ...args: string[]
): Promise<JsonObject> {
  const result = await stack().cli(as, args);
  if (result.code !== 0) {
    throw new Error(
      `eachform ${args.join(' ')} exited ${result.code}:\n${result.stderr}${result.stdout}`,
    );
  }
  const parsed: unknown = JSON.parse(result.stdout);
  if (!isObject(parsed)) throw new Error(`eachform ${args.join(' ')} printed ${result.stdout}`);
  return parsed;
}

async function generation(): Promise<number> {
  const response = await fetch(`${stack().runtimeUrl}/v1/health`, {
    signal: AbortSignal.timeout(5000),
  });
  const body: unknown = await response.json();
  const value = prop(body, 'generation');
  return prop(body, 'state') === 'active' && typeof value === 'number' ? value : 0;
}

/** Waits until the runtime serves an active generation above `above`; returns it. */
export async function nextGeneration(above: number): Promise<number> {
  return eventually(`runtime generation > ${above}`, async () => {
    const now = await generation();
    return now > above ? now : undefined;
  });
}

/** A desired-state change through the CLI, then the generation the runtime activated for it. */
export async function changeAndActivate(change: () => Promise<unknown>): Promise<number> {
  const before = await generation();
  await change();
  return nextGeneration(before);
}

/** Registers and activates the committed FieldOps contract; returns the generation. */
export async function activateContract(): Promise<number> {
  const contract = await eachform(
    'engineer',
    'contracts',
    'push',
    `${FIELDOPS}/contracts/fieldservice.contract.json`,
    ...APP_ENV,
  );
  await eachform('publisher', 'contracts', 'activate', String(contract['digest']), ...APP_ENV);
  return nextGeneration(0);
}

/** Every digest of one feature's managed publish, plan to approved artifact. */
export interface Published {
  readonly feature: string;
  readonly planManifest: string;
  readonly revision: string;
  readonly buildId: string;
  readonly artifact: string;
  readonly descriptor: unknown;
}

/** Builds plan `feature` locally, pushes the bundle as built, builds it and approves it. */
export async function publishPlan(feature: string): Promise<Published> {
  const out = `${STATE}/bundles/${feature}`;
  const built = await capture(
    process.execPath,
    [
      '--conditions=@eachform/source',
      `${REPO}packages/cli/src/bin.ts`,
      'plan',
      'build',
      `${FIELDOPS}/plans/${feature}.plan.json`,
      '--catalog',
      `${FIELDOPS}/contracts/fieldservice.catalog.json`,
      '--contract',
      `${FIELDOPS}/contracts/fieldservice.contract.json`,
      '--out',
      out,
    ],
    { PATH: process.env['PATH'] ?? '' },
  );
  if (built.code !== 0) throw new Error(`plan build exited ${built.code}: ${built.stderr}`);
  const planManifest = /^manifest (sha256:[0-9a-f]{64})$/m.exec(built.stdout)?.[1] ?? '';
  const draft = await eachform('engineer', 'feature', 'push', out, '--app', APP);
  const build = await eachform(
    'engineer',
    'build',
    'start',
    ...APP_ENV,
    '--feature',
    feature,
    '--revision',
    String(draft['revision']),
    '--wait',
  );
  if (build['state'] !== 'succeeded') throw new Error(`build ${JSON.stringify(build)}`);
  const artifact = String(build['artifactDigest']);
  const approved = await eachform(
    'publisher',
    'release',
    'approve',
    String(build['id']),
    '--digest',
    artifact,
    '--trust-root',
    TRUST_ROOT,
  );
  if (approved['manifestDigest'] !== planManifest) {
    throw new Error(`approved ${JSON.stringify(approved)}, plan manifest ${planManifest}`);
  }
  return {
    feature,
    planManifest,
    revision: String(draft['revision']),
    buildId: String(build['id']),
    artifact,
    descriptor: approved,
  };
}

/** Installs an approved artifact for `tenant` with permission grants and record operations. */
export function install(
  tenant: string,
  published: Published,
  grants: readonly string[],
  operations: string,
): Promise<JsonObject> {
  const collection = operations.slice(0, operations.indexOf('='));
  return eachform(
    'publisher',
    'install',
    tenant,
    published.feature,
    ...APP_ENV,
    '--artifact',
    published.artifact,
    ...grants.flatMap((grant) => ['--grant', grant]),
    '--collection',
    collection,
    '--operations',
    operations,
  );
}

/** The JSON of a file in the runtime's verified cache. */
export function cached(path: string): unknown {
  return JSON.parse(readFileSync(`${stack().cacheDir}/${path}`, 'utf8'));
}

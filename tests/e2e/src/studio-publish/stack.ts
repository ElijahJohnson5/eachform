// M3 slice 3 managed suite: its stack (own control database, no guard infrastructure, like
// slices 1 and 2, plus the Studio relay) and the provider side of Studio publishing: build
// revisions of Equipment Management from their plans, install the baseline, offer revisions to
// Studio tenants with the committed preview fixtures, decide requests with the CLI.
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createServer } from 'node:net';

import type { Browser, Page } from 'playwright';

import { closeDb, getDb } from '../../../../apps/reference-field-service/src/server/db/client.ts';
import { seed } from '../../../../apps/reference-field-service/src/server/db/seed.ts';
import { setup as resetAppDatabase } from '../../../../apps/reference-field-service/src/test/global-setup.ts';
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
  TRUST_ROOT,
  withDatabase,
} from '../managed/stack.ts';

/** The run's state directory and control database; `startStack` names them per spec. */
let state = `${REPO}target/e2e-managed-studio-publish`;
let controlDatabase = 'eachform_control_e2e_studio_publish';
export const FIELDOPS = `${REPO}apps/reference-field-service/eachform`;
export const FEATURE = 'equipment-management';
export const APP_ENV = ['--app', APP, '--env', ENVIRONMENT];
export const FIXTURES = `${FIELDOPS}/previews/equipment-management.preview.json`;
const ENV_PATH = `/orgs/${ORG}/apps/${APP}/environments/${ENVIRONMENT}`;

/** The plan of each revision. */
export const PLANS = {
  '1.0.0': `${FIELDOPS}/plans/equipment-management.plan.json`,
  '1.1.0': `${FIELDOPS}/plans/revisions/equipment-management-1.1.0.plan.json`,
  '2.0.0': `${FIELDOPS}/plans/revisions/equipment-management-2.0.0.plan.json`,
} as const;
export type Version = keyof typeof PLANS;

let current: ManagedStack | undefined;
let broker = '';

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

/** Signs in to the provider Console as `email`. */
async function consoleSession(browser: Browser, email: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: stack().managementUrl });
  const page = await context.newPage();
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(MANAGEMENT_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/dashboard');
  return page;
}

/** Issues the Studio broker and opts tenants in, in the Console, as the owner would. */
async function connectStudio(browser: Browser, tenants: readonly string[]): Promise<string> {
  const owner = await consoleSession(browser, MANAGEMENT_USERS.owner);
  await owner.goto(`${ENV_PATH}/credentials`);
  await owner.getByLabel('Name').fill('fieldops-studio');
  await owner.getByLabel('Issue a Studio broker credential').check();
  await owner.getByLabel(/Let the broker report this app.s guard rollouts/).check();
  await owner.getByRole('button', { name: 'Issue credential' }).click();
  const token = owner.getByLabel('credential', { exact: true });
  await token.waitFor();
  const issued = (await token.textContent())?.trim() ?? '';
  for (const tenant of tenants) {
    // oxlint-disable-next-line no-await-in-loop -- one Console page, one tenant at a time
    await owner.goto(ENV_PATH);
    const item = owner
      .getByRole('listitem')
      .filter({ has: owner.locator('code').getByText(tenant, { exact: true }) });
    // oxlint-disable-next-line no-await-in-loop -- as above
    await item.getByRole('button', { name: 'Enable Studio' }).click();
    // oxlint-disable-next-line no-await-in-loop -- as above
    await item.getByRole('button', { name: 'Disable Studio' }).waitFor();
  }
  await owner.context().close();
  return issued;
}

/** Management, build worker, runtime (no kill switch), Studio broker, app (no index). */
export async function startStack(browser: Browser, name = 'studio_publish'): Promise<void> {
  state = `${REPO}target/e2e-managed-${name.replaceAll('_', '-')}`;
  controlDatabase = `eachform_control_e2e_${name}`;
  const adminUrl = process.env['E2E_CONTROL_ADMIN_URL'];
  const appDatabaseUrl = process.env['DATABASE_URL'];
  if (!adminUrl || !appDatabaseUrl) {
    throw new Error(
      'E2E_CONTROL_ADMIN_URL and DATABASE_URL are not set: run `mise run e2e:managed`',
    );
  }
  rmSync(state, { recursive: true, force: true });
  await resetAppDatabase();
  await seed(getDb());
  await recreateDatabase(adminUrl, controlDatabase);
  const [management, runtime, app] = await Promise.all([freePort(), freePort(), freePort()]);
  current = new ManagedStack({
    dir: state,
    controlDatabaseUrl: withDatabase(adminUrl, controlDatabase),
    appDatabaseUrl,
    ports: { management, runtime, app },
    runtimeKey: {
      id: `m3-${name.replaceAll('_', '-')}-1`,
      secret: randomBytes(32).toString('hex'),
    },
    pollIntervalSeconds: 1,
    leaseSeconds: 86_400,
    echo: process.env['E2E_VERBOSE'] === '1',
  });
  await current.prepare();
  await current.startManagement();
  current.startBuildWorker();
  await current.startRuntime({ killSwitch: false });
  broker = await connectStudio(browser, ['tenant-a', 'tenant-b']);
  await current.startApp(
    { EACHFORM_STUDIO_URL: current.managementUrl, EACHFORM_STUDIO_BROKER_TOKEN: broker },
    { installationIndex: false },
  );
}

export function brokerToken(): string {
  return broker;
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

/** The runtime's active generation (0 before the first). */
export async function generation(): Promise<number> {
  const response = await fetch(`${stack().runtimeUrl}/v1/health`, {
    signal: AbortSignal.timeout(5000),
  });
  const body: unknown = await response.json();
  const value = prop(body, 'generation');
  return prop(body, 'state') === 'active' && typeof value === 'number' ? value : 0;
}

export async function nextGeneration(above: number): Promise<number> {
  return eventually(`runtime generation > ${above}`, async () => {
    const now = await generation();
    return now > above ? now : undefined;
  });
}

/** Registers and activates the committed FieldOps contract. */
export async function activateContract(): Promise<void> {
  const contract = await eachform(
    'engineer',
    'contracts',
    'push',
    `${FIELDOPS}/contracts/fieldservice.contract.json`,
    ...APP_ENV,
  );
  await eachform('publisher', 'contracts', 'activate', String(contract['digest']), ...APP_ENV);
  await nextGeneration(0);
}

/** One built revision: the digests from plan build to the succeeded build. */
export interface Revision {
  readonly version: string;
  readonly planManifest: string;
  readonly buildId: string;
  readonly artifact: string;
}

/** Builds a revision's plan locally, pushes the bundle as built and builds it (not approved). */
export async function buildRevision(version: Version): Promise<Revision> {
  return buildPlanRevision(version, PLANS[version]);
}

/** Builds `plan` (a feature plan of version `version`) the same way. */
export async function buildPlanRevision(version: string, plan: string): Promise<Revision> {
  const out = `${state}/bundles/${version}`;
  const built = await capture(
    process.execPath,
    [
      '--conditions=@eachform/source',
      `${REPO}packages/cli/src/bin.ts`,
      'plan',
      'build',
      plan,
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
    FEATURE,
    '--revision',
    String(draft['revision']),
    '--wait',
  );
  if (build['state'] !== 'succeeded') throw new Error(`build ${JSON.stringify(build)}`);
  return {
    version,
    planManifest,
    buildId: String(build['id']),
    artifact: String(build['artifactDigest']),
  };
}

/** Approves and installs the baseline for `tenant` the provider way (before Studio). */
export async function installBaseline(revision: Revision, tenant: string): Promise<void> {
  await eachform(
    'publisher',
    'release',
    'approve',
    revision.buildId,
    '--digest',
    revision.artifact,
    '--trust-root',
    TRUST_ROOT,
  );
  await eachform(
    'publisher',
    'install',
    tenant,
    FEATURE,
    ...APP_ENV,
    '--artifact',
    revision.artifact,
    '--grant',
    'jobs.read',
    '--collection',
    'equipment',
    '--operations',
    'equipment=create,list,read,update',
  );
}

/** Offers a built revision to Studio tenants with the committed preview fixtures. */
export async function offer(revision: Revision): Promise<JsonObject> {
  return eachform(
    'engineer',
    'studio',
    'offer',
    revision.buildId,
    ...APP_ENV,
    '--digest',
    revision.artifact,
    '--fixtures',
    FIXTURES,
  );
}

/** The provider's view of the newest request from `tenant`. */
export async function latestRequest(tenant: string): Promise<JsonObject> {
  const listed = await eachform('publisher', 'publication', 'list', ...APP_ENV);
  const requests = prop(listed, 'requests');
  const found = Array.isArray(requests)
    ? requests.find((request) => prop(request, 'tenant') === tenant)
    : undefined;
  if (!isObject(found)) throw new Error(`no request from ${tenant}: ${JSON.stringify(listed)}`);
  return found;
}

/** `publication approve` exactly as given; the raw result (a refusal is not an exception). */
export function approve(id: string, artifact: string, binding: string) {
  return stack().cli('publisher', [
    'publication',
    'approve',
    id,
    ...APP_ENV,
    '--digest',
    artifact,
    '--binding',
    binding,
  ]);
}

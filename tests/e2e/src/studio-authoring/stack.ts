// M4 slice 1 managed suite (ADR-0023): its stack (own control database, no guard infrastructure,
// like the M3 Studio suites) with the app's Studio relay running conversational authoring on the
// deterministic scripted adapter, and the provider side: publish Equipment Management and
// Customer Issue Tracking from their plans and install both for tenant A.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';

import type { Browser } from 'playwright';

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

const STATE = `${REPO}target/e2e-managed-studio-authoring`;
const CONTROL_DATABASE = 'eachform_control_e2e_studio_authoring';
export const FIELDOPS = `${REPO}apps/reference-field-service/eachform`;
export const APP_ENV = ['--app', APP, '--env', ENVIRONMENT];
const ENV_PATH = `/orgs/${ORG}/apps/${APP}/environments/${ENVIRONMENT}`;
export const SCRIPT = `${STATE}/authoring.script.json`;

let current: ManagedStack | undefined;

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

/** Issues the Studio broker and opts tenants in, in the Console, as the owner would. */
async function connectStudio(browser: Browser, tenants: readonly string[]): Promise<string> {
  const context = await browser.newContext({ baseURL: stack().managementUrl });
  const owner = await context.newPage();
  await owner.goto('/login');
  await owner.getByLabel('Email').fill(MANAGEMENT_USERS.owner);
  await owner.getByLabel('Password').fill(MANAGEMENT_PASSWORD);
  await owner.getByRole('button', { name: 'Sign in' }).click();
  await owner.waitForURL('**/dashboard');
  await owner.goto(`${ENV_PATH}/credentials`);
  await owner.getByLabel('Name').fill('fieldops-studio');
  await owner.getByLabel('Issue a Studio broker credential').check();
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
  await context.close();
  return issued;
}

/**
 * The committed demo script plus test-only steps: answers that never use a tool, and plans the
 * checks keep refusing, until the turn runs out of its 12 tool calls (each refused batch is a
 * new attempt in the scripted tool loop).
 */
function writeScript(): void {
  const demo: unknown = JSON.parse(
    readFileSync(`${FIELDOPS}/authoring/studio-demo.script.json`, 'utf8'),
  );
  const steps = isObject(demo) && Array.isArray(demo['steps']) ? demo['steps'] : [];
  const attempts = Array.from({ length: 12 }, (_, attempt) => attempt);
  const invalid = [
    ...attempts.map((attempt) => ({
      when: { includes: ['malformed answer test'], attempt },
      reply: { raw: { kind: 'plan', message: 42 } },
    })),
    ...attempts.map((attempt) => ({
      when: { includes: ['unchecked plan test'], attempt },
      reply: {
        kind: 'plan',
        message: 'Draft for the shop leads.',
        patch: [
          {
            op: 'replace',
            path: '/pages/equipment-out-of-service/audience',
            value: { roles: ['shop_lead'] },
          },
        ],
      },
    })),
  ];
  mkdirSync(STATE, { recursive: true });
  writeFileSync(SCRIPT, JSON.stringify({ script: 1, steps: [...invalid, ...steps] }));
}

/** Management, build worker, runtime, Studio broker, app with scripted authoring. */
export async function startStack(browser: Browser): Promise<void> {
  const adminUrl = process.env['E2E_CONTROL_ADMIN_URL'];
  const appDatabaseUrl = process.env['DATABASE_URL'];
  if (!adminUrl || !appDatabaseUrl) {
    throw new Error(
      'E2E_CONTROL_ADMIN_URL and DATABASE_URL are not set: run `mise run e2e:managed`',
    );
  }
  rmSync(STATE, { recursive: true, force: true });
  writeScript();
  await resetAppDatabase();
  await seed(getDb());
  await recreateDatabase(adminUrl, CONTROL_DATABASE);
  const [management, runtime, app] = await Promise.all([freePort(), freePort(), freePort()]);
  current = new ManagedStack({
    dir: STATE,
    controlDatabaseUrl: withDatabase(adminUrl, CONTROL_DATABASE),
    appDatabaseUrl,
    ports: { management, runtime, app },
    runtimeKey: { id: 'm4-studio-authoring-1', secret: randomBytes(32).toString('hex') },
    pollIntervalSeconds: 1,
    leaseSeconds: 86_400,
    echo: process.env['E2E_VERBOSE'] === '1',
  });
  await current.prepare();
  await current.startManagement();
  current.startBuildWorker();
  await current.startRuntime({ killSwitch: false });
  const broker = await connectStudio(browser, ['tenant-a', 'tenant-b']);
  await current.startApp(
    {
      EACHFORM_STUDIO_URL: current.managementUrl,
      EACHFORM_STUDIO_BROKER_TOKEN: broker,
      EACHFORM_AUTHORING_MODEL: 'scripted',
      EACHFORM_AUTHORING_SCRIPT: SCRIPT,
    },
    { installationIndex: false },
  );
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
async function eventually<T>(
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

/** One approved artifact built from a committed plan. */
export interface Published {
  readonly feature: string;
  readonly planManifest: string;
  readonly artifact: string;
  readonly buildId: string;
}

/**
 * Builds a committed plan of `feature` (default `plans/<feature>.plan.json`) locally, pushes the
 * bundle as built, builds it and approves it.
 */
export async function publishPlan(
  feature: string,
  plan = `${feature}.plan.json`,
): Promise<Published> {
  const out = `${STATE}/bundles/${plan.replaceAll('/', '-')}`;
  const built = await capture(
    process.execPath,
    [
      '--conditions=@eachform/source',
      `${REPO}packages/cli/src/bin.ts`,
      'plan',
      'build',
      `${FIELDOPS}/plans/${plan}`,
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
  await eachform(
    'publisher',
    'release',
    'approve',
    String(build['id']),
    '--digest',
    artifact,
    '--trust-root',
    TRUST_ROOT,
  );
  return { feature, planManifest, artifact, buildId: String(build['id']) };
}

/**
 * Offers a published feature to Studio tenants with its committed preview fixtures, so Studio's
 * Home lists it (the features Studio shows are the ones the provider offers).
 */
export async function offer(published: Published): Promise<void> {
  await eachform(
    'engineer',
    'studio',
    'offer',
    published.buildId,
    ...APP_ENV,
    '--digest',
    published.artifact,
    '--fixtures',
    `${FIELDOPS}/previews/${published.feature}.preview.json`,
  );
}

/** Installs a published feature for `tenant` with grants and record operations. */
export async function install(
  tenant: string,
  published: Published,
  grants: readonly string[],
  operations: string,
): Promise<void> {
  const collection = operations.slice(0, operations.indexOf('='));
  await eachform(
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

/** The installations of the environment, per the control plane. */
export async function installations(): Promise<unknown> {
  return prop(await eachform('publisher', 'installations', 'list', ...APP_ENV), 'installations');
}

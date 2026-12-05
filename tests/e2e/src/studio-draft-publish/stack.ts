// M4 slice 2 managed suite (ADR-0024): its stack (own control database, no guard infrastructure,
// like the other Studio suites) with the app's Studio relay running conversational authoring on
// the deterministic scripted adapter, and the provider side: publish Equipment Management 1.0.0
// from its plan, install it for tenant A, offer it to Studio, and decide requests with the CLI.
// The M4 slice 3 suite (ADR-0025, `studio-refine.e2e.ts`) runs on the same stack with its own
// state directory and control database (`Suite`).
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';

import { postgresTlsConfig } from '@eachform/server/tls';
import { Client } from 'pg';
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

/** One managed suite on this stack: its state directory and its own control database. */
export interface Suite {
  readonly name: string;
  readonly database: string;
  /** Studio's single-shot fallback instead of the tool loop (ADR-0029). */
  readonly singleShot?: boolean;
}

export const DRAFT_PUBLISH: Suite = {
  name: 'studio-draft-publish',
  database: 'eachform_control_e2e_studio_draft_publish',
};

let suite = DRAFT_PUBLISH;
const state = () => `${REPO}target/e2e-managed-${suite.name}`;
const FIELDOPS = `${REPO}apps/reference-field-service/eachform`;
export const FEATURE = 'equipment-management';
export const APP_ENV = ['--app', APP, '--env', ENVIRONMENT];
const ENV_PATH = `/orgs/${ORG}/apps/${APP}/environments/${ENVIRONMENT}`;

/** Messages the test-only script steps answer (each with one checked plan patch). */
export const MESSAGES = {
  /** Refines the demo draft: a new page title (draft 3). */
  retitle: 'Retitle test: call the new page Out-of-service equipment (shop).',
  /** A required field the provider's sample records do not have: the build fails review. */
  required: 'Required field test: every piece of equipment needs an asset tag.',
  /** A storage layout change (collection version 2), like the provider's 2.0.0. */
  location: 'Location test: record where each piece of equipment is kept.',
  /** M4 slice 3: refines the installed Studio revision's page (1.2.0). */
  refine: 'Refine test: call the shop page Out-of-service equipment (refined) and make it 1.2.0.',
  /** M4 slice 3: another refinement, for conversations an installation change makes stale. */
  concurrent: 'Concurrent test: call the shop page Out-of-service equipment (concurrent).',
} as const;

let current: ManagedStack | undefined;
let broker = '';
let browserForConsole: Browser | undefined;

export function stack(): ManagedStack {
  if (!current) throw new Error('the managed stack is not started');
  return current;
}

export function brokerToken(): string {
  return broker;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

/** Signs the owner in to the Console; returns the page (close its context when done). */
async function consolePage(browser: Browser) {
  const context = await browser.newContext({ baseURL: stack().managementUrl });
  const owner = await context.newPage();
  await owner.goto('/login');
  await owner.getByLabel('Email').fill(MANAGEMENT_USERS.owner);
  await owner.getByLabel('Password').fill(MANAGEMENT_PASSWORD);
  await owner.getByRole('button', { name: 'Sign in' }).click();
  await owner.waitForURL('**/dashboard');
  return owner;
}

/** Turns Studio on or off for `tenant` in the Console, as the owner would. */
export async function setStudio(tenant: string, enabled: boolean): Promise<void> {
  if (!browserForConsole) throw new Error('no browser');
  const owner = await consolePage(browserForConsole);
  await owner.goto(ENV_PATH);
  const item = owner
    .getByRole('listitem')
    .filter({ has: owner.locator('code').getByText(tenant, { exact: true }) });
  await item.getByRole('button', { name: enabled ? 'Enable Studio' : 'Disable Studio' }).click();
  await item.getByRole('button', { name: enabled ? 'Disable Studio' : 'Enable Studio' }).waitFor();
  await owner.context().close();
}

/** Issues the Studio broker and opts tenants in. */
async function connectStudio(browser: Browser, tenants: readonly string[]): Promise<string> {
  const owner = await consolePage(browser);
  await owner.goto(`${ENV_PATH}/credentials`);
  await owner.getByLabel('Name').fill('fieldops-studio');
  await owner.getByLabel('Issue a Studio broker credential').check();
  await owner.getByRole('button', { name: 'Issue credential' }).click();
  const token = owner.getByLabel('credential', { exact: true });
  await token.waitFor();
  const issued = (await token.textContent())?.trim() ?? '';
  await owner.context().close();
  for (const tenant of tenants) {
    // oxlint-disable-next-line no-await-in-loop -- one Console page, one tenant at a time
    await setStudio(tenant, true);
  }
  return issued;
}

/** A scripted step answering messages that include `includes` with a plan patch. */
function plan(includes: string, message: string, patch: readonly unknown[]) {
  return { when: { includes: [includes] }, reply: { kind: 'plan', message, patch } };
}

/** The committed demo script plus the test-only steps (before it: the demo matches broadly). */
function writeScript(): void {
  const demo: unknown = JSON.parse(
    readFileSync(`${FIELDOPS}/authoring/studio-demo.script.json`, 'utf8'),
  );
  const steps = isObject(demo) && Array.isArray(demo['steps']) ? demo['steps'] : [];
  const extra = [
    plan('retitle test', 'Draft: the new page is called "Out-of-service equipment (shop)".', [
      {
        op: 'replace',
        path: '/pages/equipment-out-of-service/title',
        value: 'Out-of-service equipment (shop)',
      },
    ]),
    plan('required field test', 'Draft: every piece of equipment gets a required asset tag.', [
      { op: 'replace', path: '/feature/version', value: '1.2.0' },
      {
        op: 'add',
        path: '/collections/equipment/record/properties/assetTag',
        value: { type: 'string', minLength: 1, maxLength: 32 },
      },
      { op: 'add', path: '/collections/equipment/record/required/-', value: 'assetTag' },
      {
        op: 'add',
        path: '/pages/job-equipment/views/1/fields/-',
        value: { field: 'assetTag', label: 'Asset tag' },
      },
    ]),
    plan('refine test', 'Draft: the shop page is called "Out-of-service equipment (refined)".', [
      { op: 'replace', path: '/feature/version', value: '1.2.0' },
      {
        op: 'replace',
        path: '/pages/equipment-out-of-service/title',
        value: 'Out-of-service equipment (refined)',
      },
    ]),
    plan('concurrent test', 'Draft: the shop page is called "(concurrent)".', [
      { op: 'replace', path: '/feature/version', value: '1.3.0' },
      {
        op: 'replace',
        path: '/pages/equipment-out-of-service/title',
        value: 'Out-of-service equipment (concurrent)',
      },
    ]),
    plan('location test', 'Draft: equipment records get a location (a new storage layout).', [
      { op: 'replace', path: '/feature/version', value: '2.0.0' },
      { op: 'add', path: '/collections/equipment/version', value: 2 },
      {
        op: 'add',
        path: '/collections/equipment/record/properties/location',
        value: { type: 'string', maxLength: 120 },
      },
    ]),
  ];
  mkdirSync(state(), { recursive: true });
  writeFileSync(
    `${state()}/authoring.script.json`,
    JSON.stringify({ script: 1, steps: [...extra, ...steps] }),
  );
}

/** Management, build worker, runtime, Studio broker, app with scripted authoring. */
export async function startStack(browser: Browser, of: Suite = DRAFT_PUBLISH): Promise<void> {
  suite = of;
  const adminUrl = process.env['E2E_CONTROL_ADMIN_URL'];
  const appDatabaseUrl = process.env['DATABASE_URL'];
  if (!adminUrl || !appDatabaseUrl) {
    throw new Error(
      'E2E_CONTROL_ADMIN_URL and DATABASE_URL are not set: run `mise run e2e:managed`',
    );
  }
  browserForConsole = browser;
  rmSync(state(), { recursive: true, force: true });
  writeScript();
  await resetAppDatabase();
  await seed(getDb());
  await recreateDatabase(adminUrl, suite.database);
  const [management, runtime, app] = await Promise.all([freePort(), freePort(), freePort()]);
  current = new ManagedStack({
    dir: state(),
    controlDatabaseUrl: withDatabase(adminUrl, suite.database),
    appDatabaseUrl,
    ports: { management, runtime, app },
    runtimeKey: { id: `m4-${suite.name}-1`, secret: randomBytes(32).toString('hex') },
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
    {
      EACHFORM_STUDIO_URL: current.managementUrl,
      EACHFORM_STUDIO_BROKER_TOKEN: broker,
      EACHFORM_AUTHORING_MODEL: 'scripted',
      EACHFORM_AUTHORING_SCRIPT: `${state()}/authoring.script.json`,
      ...(suite.singleShot ? { EACHFORM_AUTHORING_MODE: 'single-shot' } : {}),
    },
    { installationIndex: false },
  );
}

/** Runs one statement on the suite's control database (tests that tamper with stored state). */
export async function controlSql(text: string, values: readonly unknown[] = []) {
  const adminUrl = process.env['E2E_CONTROL_ADMIN_URL'] ?? '';
  const client = new Client(postgresTlsConfig(withDatabase(adminUrl, suite.database)));
  await client.connect();
  try {
    return (await client.query(text, [...values])).rows;
  } finally {
    await client.end();
  }
}

export async function stopStack(): Promise<void> {
  await current?.stopAll();
  await closeDb();
}

type JsonObject = Readonly<Record<string, unknown>>;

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

/** The provider's 1.0.0, built from its committed plan and approved. */
export interface Base {
  readonly buildId: string;
  readonly planManifest: string;
  readonly artifact: string;
}

export async function publishBase(): Promise<Base> {
  const out = `${state()}/bundles/equipment-management`;
  const built = await capture(
    process.execPath,
    [
      '--conditions=@eachform/source',
      `${REPO}packages/cli/src/bin.ts`,
      'plan',
      'build',
      `${FIELDOPS}/plans/equipment-management.plan.json`,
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
  return { buildId: String(build['id']), planManifest, artifact };
}

/** Installs (or reinstalls) the base for tenant A the provider way. */
export async function installBase(base: Base): Promise<void> {
  await eachform(
    'publisher',
    'install',
    'tenant-a',
    FEATURE,
    ...APP_ENV,
    '--artifact',
    base.artifact,
    '--grant',
    'jobs.read',
    '--collection',
    'equipment',
    '--operations',
    'equipment=create,list,read,update',
  );
}

/** Offers the base to Studio tenants with the committed preview fixtures. */
export async function offerBase(base: Base): Promise<void> {
  await eachform(
    'engineer',
    'studio',
    'offer',
    base.buildId,
    ...APP_ENV,
    '--digest',
    base.artifact,
    '--fixtures',
    `${FIELDOPS}/previews/equipment-management.preview.json`,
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

/** The installed artifact for tenant A, per the control plane. */
export async function installedArtifact(): Promise<unknown> {
  const listed = await eachform('publisher', 'installations', 'list', ...APP_ENV);
  const installations = prop(listed, 'installations');
  const found = Array.isArray(installations)
    ? installations.find((item) => prop(item, 'tenant') === 'tenant-a')
    : undefined;
  return prop(found, 'artifact');
}

/** The JSON of a file in the runtime's verified cache. */
export function cached(path: string): unknown {
  return JSON.parse(readFileSync(`${stack().cacheDir}/${path}`, 'utf8'));
}

/** The bytes of a blob in the runtime's verified cache. */
export function cachedBlob(digest: string): Buffer {
  return readFileSync(`${stack().cacheDir}/blobs/${digest.slice('sha256:'.length)}`);
}

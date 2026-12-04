// M3 slice 1: Equipment Management, a Level 2 feature (pages and a job-anchored collection, no
// logic), published through the managed path. The bundle `eachform plan build` writes from
// eachform/plans/equipment-management.plan.json is pushed as is (a declarative source bundle),
// built (the build worker validates it and passes its manifest through, ADR-0017), approved by
// digest, and installed per tenant with explicit record-operation grants that travel in the
// signed snapshot. The managed runtime enforces those grants as local mode does (ADR-0016).
//
// The stack here has no guard infrastructure at all: the runtime runs without a kill-switch file
// and the app without the signed installation index (the guard outage bypass), and the feature
// has no guard, so the signed index lists no hook for any tenant.
//
// Everything is real: management (SLH-DSA signing with the `keys:dev` keys, queue worker and
// scheduler), the build worker, the runtime in managed mode, the built reference app, Postgres,
// S3 and Chromium. The browser only ever talks to the app.
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closeDb, getDb } from '../../../apps/reference-field-service/src/server/db/client.ts';
import { seed } from '../../../apps/reference-field-service/src/server/db/seed.ts';
import { setup as resetAppDatabase } from '../../../apps/reference-field-service/src/test/global-setup.ts';
import { call, JOBS, sessionCookie, storedRecords, USERS } from './harness.ts';
import {
  APP,
  capture,
  ENVIRONMENT,
  ManagedStack,
  recreateDatabase,
  REPO,
  TRUST_ROOT,
  withDatabase,
} from './managed/stack.ts';
import { signIn, waitForSaved } from './pages.ts';

const FEATURE = 'equipment-management';
const STATE = `${REPO}target/e2e-managed-equipment`;
const BUNDLE = `${STATE}/bundle`;
const FIELDOPS = `${REPO}apps/reference-field-service/eachform`;
const APP_ENV = ['--app', APP, '--env', ENVIRONMENT];
const ALL_OPERATIONS = 'equipment=create,list,read,update';
const JOB = JOBS.acmeCommercialHigh;
const BIRCH_JOB = JOBS.birchCommercialHigh;

let stack: ManagedStack;
let browser: Browser;
let artifact = '';
/** The canonical manifest digest `eachform plan build` printed. */
let planManifest = '';
/** Tenant A's record, created in the browser and edited there. */
let recordId = '';

// --- helpers -----------------------------------------------------------------------------------

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

/** Polls `check` until it returns a value (not undefined); generous "not hung" ceiling. */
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

type JsonObject = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function prop(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const key of path) current = isObject(current) ? current[key] : undefined;
  return current;
}

/** Runs the `eachform` CLI as `as` and parses its `--json` output. */
async function eachform(as: 'engineer' | 'publisher', ...args: string[]): Promise<JsonObject> {
  const result = await stack.cli(as, args);
  if (result.code !== 0) {
    throw new Error(
      `eachform ${args.join(' ')} exited ${result.code}:\n${result.stderr}${result.stdout}`,
    );
  }
  const parsed: unknown = JSON.parse(result.stdout);
  if (!isObject(parsed)) throw new Error(`eachform ${args.join(' ')} printed ${result.stdout}`);
  return parsed;
}

async function health(): Promise<{ state: unknown; generation: number }> {
  const response = await fetch(`${stack.runtimeUrl}/v1/health`, {
    signal: AbortSignal.timeout(5000),
  });
  const body: unknown = await response.json();
  const generation = prop(body, 'generation');
  return {
    state: prop(body, 'state'),
    generation: typeof generation === 'number' ? generation : 0,
  };
}

/** Waits until the runtime serves a generation above `above`, active; returns it. */
async function nextGeneration(above: number): Promise<number> {
  return eventually(`runtime generation > ${above}`, async () => {
    const h = await health();
    return h.state === 'active' && h.generation > above ? h.generation : undefined;
  });
}

/** A desired-state change through the CLI, then the generation the runtime activated for it. */
async function changeAndActivate(change: () => Promise<unknown>): Promise<number> {
  const before = (await health()).generation;
  await change();
  return nextGeneration(before);
}

const install = (tenant: string, ...operations: string[]) =>
  eachform(
    'publisher',
    'install',
    tenant,
    FEATURE,
    ...APP_ENV,
    '--artifact',
    artifact,
    '--grant',
    'jobs.read',
    '--collection',
    'equipment',
    ...operations.flatMap((granted) => ['--operations', granted]),
  );

function browserHeaders(cookie: string): Record<string, string> {
  return {
    cookie,
    origin: stack.appUrl,
    'sec-fetch-site': 'same-origin',
    'x-eachform-request': '1',
  };
}

/** A browser-shaped request to the app's same-origin page route. */
function pageRequest(cookie: string, slug: string, pageContext: Record<string, string>) {
  return call('POST', '/api/eachform/pages', {
    base: stack.appUrl,
    body: { surface: 'custom.page', slug, pageContext },
    headers: browserHeaders(cookie),
  });
}

/** A browser-shaped request to the app's same-origin page submit route. */
function pageSubmit(
  cookie: string,
  body: {
    slug: string;
    pageContext: Record<string, string>;
    formId: string;
    values: Record<string, unknown>;
    expectedVersion?: number;
  },
) {
  return call('POST', '/api/eachform/page-submit', {
    base: stack.appUrl,
    body: {
      surface: 'custom.page',
      feature: FEATURE,
      pageId: body.slug,
      idempotencyKey: randomBytes(16).toString('hex'),
      ...body,
    },
    headers: browserHeaders(cookie),
  });
}

interface Item {
  readonly id: string;
  readonly version: number;
  readonly body: Record<string, unknown>;
}

/** The records a page lists under data key `key`. */
function listed(body: unknown, key: string): Item[] {
  const items = prop(body, 'page', 'panel', 'data', key, 'items');
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a page-response body
  return Array.isArray(items) ? (items as Item[]) : [];
}

/** The uniform not-found every withheld page answers (the same as an unknown slug). */
async function notFound(cookie: string): Promise<unknown> {
  return pageRequest(cookie, 'no-such-page', {});
}

const create = (cookie: string, jobId: string, name: string) =>
  pageSubmit(cookie, {
    slug: 'job-equipment',
    pageContext: { jobId },
    formId: 'add',
    values: { name, serial: `S-${name}`, status: 'ok', notes: '' },
  });

const edit = (cookie: string, id: string, version: number, status: string) =>
  pageSubmit(cookie, {
    slug: 'equipment-edit',
    pageContext: { recordId: id },
    formId: 'item',
    values: { name: 'Torque wrench', serial: 'TW-1042', status, notes: '' },
    expectedVersion: version,
  });

function mainNav(page: Page) {
  return page.getByRole('navigation').first();
}

/** Every request went to the app's origin; none to the runtime. */
function expectAppOnly(requests: readonly string[]): void {
  const origins = new Set(requests.map((url) => new URL(url).origin));
  expect([...origins]).toEqual([stack.appUrl]);
  expect(requests.some((url) => url.includes(new URL(stack.runtimeUrl).host))).toBe(false);
}

/** The JSON of a file in the runtime's verified cache. */
function cached(path: string): unknown {
  return JSON.parse(readFileSync(`${stack.cacheDir}/${path}`, 'utf8'));
}

// --- the stack ---------------------------------------------------------------------------------

beforeAll(async () => {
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
  await recreateDatabase(adminUrl, 'eachform_control_e2e_equipment');

  const [management, runtime, app] = await Promise.all([freePort(), freePort(), freePort()]);
  stack = new ManagedStack({
    dir: STATE,
    controlDatabaseUrl: withDatabase(adminUrl, 'eachform_control_e2e_equipment'),
    appDatabaseUrl,
    ports: { management, runtime, app },
    runtimeKey: { id: 'm3-equipment-1', secret: randomBytes(32).toString('hex') },
    pollIntervalSeconds: 1,
    leaseSeconds: 86_400,
    echo: process.env['E2E_VERBOSE'] === '1',
  });
  await stack.prepare();
  await stack.startManagement();
  stack.startBuildWorker();
  // No guard infrastructure: no kill-switch file, no installation index in the app.
  await stack.startRuntime({ killSwitch: false });
  await stack.startApp({}, { installationIndex: false });
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await stack?.stopAll();
  await closeDb();
});

// --- the slice ---------------------------------------------------------------------------------

describe('M3 slice 1: Equipment Management through the managed path', () => {
  it('publishes the exact plan bundle: one manifest digest from plan build to the runtime', async () => {
    // 1. Build the plan locally (no API): the bundle and its canonical manifest digest.
    const built = await capture(
      process.execPath,
      [
        '--conditions=@eachform/source',
        `${REPO}packages/cli/src/bin.ts`,
        'plan',
        'build',
        `${FIELDOPS}/plans/${FEATURE}.plan.json`,
        '--catalog',
        `${FIELDOPS}/contracts/fieldservice.catalog.json`,
        '--contract',
        `${FIELDOPS}/contracts/fieldservice.contract.json`,
        '--out',
        BUNDLE,
      ],
      { PATH: process.env['PATH'] ?? '' },
    );
    if (built.code !== 0) throw new Error(`plan build exited ${built.code}: ${built.stderr}`);
    planManifest = /^manifest (sha256:[0-9a-f]{64})$/m.exec(built.stdout)?.[1] ?? '';
    expect(planManifest).toMatch(/^sha256:/);

    // 2. The environment's contract (engineer registers, publisher activates).
    const contract = await eachform(
      'engineer',
      'contracts',
      'push',
      `${FIELDOPS}/contracts/fieldservice.contract.json`,
      ...APP_ENV,
    );
    await eachform('publisher', 'contracts', 'activate', String(contract['digest']), ...APP_ENV);
    const contractOnly = await nextGeneration(0);

    // 3. Push the bundle as built and build it (engineer).
    const draft = await eachform('engineer', 'feature', 'push', BUNDLE, '--app', APP);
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
    expect(build).toMatchObject({
      state: 'succeeded',
      artifactDigest: expect.stringMatching(/^sha256:/),
    });
    artifact = String(build['artifactDigest']);

    // 4. What the provider reviews: the report says the manifest was passed through, with the
    // plan's digest, and nothing was compiled.
    const status = await eachform('engineer', 'build', 'status', String(build['id']));
    expect(prop(status, 'report', 'stages')).toEqual([
      expect.objectContaining({ name: 'validate', outcome: 'succeeded' }),
      expect.objectContaining({ name: 'compile', outcome: 'succeeded' }),
      expect.objectContaining({ name: 'test', outcome: 'succeeded' }),
    ]);
    expect(prop(status, 'report', 'reproducible')).toBeNull();
    const diagnostics = prop(status, 'report', 'diagnostics');
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'manifest.declarative',
        message: expect.stringContaining(planManifest),
      }),
    );

    // 5. The publisher approves exactly that artifact; the signed descriptor pins the manifest.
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
    expect(approved).toMatchObject({ artifactDigest: artifact, manifestDigest: planManifest });

    // 6. Install for tenant A with every record operation (publisher).
    const installed = await install('tenant-a', ALL_OPERATIONS);
    expect(installed).toMatchObject({
      artifact,
      version: '1.0.0',
      collections: ['equipment'],
      collectionOperations: { equipment: ['create', 'list', 'read', 'update'] },
      state: 'enabled',
    });
    const generation = await nextGeneration(contractOnly);

    // 7. The runtime activated that generation: its verified cache holds the signed snapshot with
    // the artifact and the grants, the approved descriptor, and the manifest bytes themselves.
    const state = cached('state.json');
    expect(prop(state, 'active')).toBe(generation);
    const sync = cached(`generations/${generation}/sync.json`);
    const snapshot = prop(sync, 'snapshot', 'payload');
    expect(prop(snapshot, 'installations')).toEqual([
      {
        tenant: 'tenant-a',
        feature: FEATURE,
        artifact,
        grants: ['jobs.read'],
        collections: ['equipment'],
        collectionOperations: { equipment: ['create', 'list', 'read', 'update'] },
      },
    ]);
    const envelope = cached(`artifacts/${artifact.slice('sha256:'.length)}.json`);
    expect(prop(envelope, 'payload', 'manifest', 'digest')).toBe(planManifest);
    const manifestBytes = readFileSync(
      `${stack.cacheDir}/blobs/${planManifest.slice('sha256:'.length)}`,
    );
    expect(JSON.parse(manifestBytes.toString('utf8'))).toEqual(
      JSON.parse(readFileSync(`${BUNDLE}/manifest.json`, 'utf8')),
    );
    // No guard anywhere: the signed index names no hook for any tenant.
    expect(prop(sync, 'index', 'payload', 'tenants')).toEqual({});
    // The runtime acknowledged the artifact to management.
    const acknowledged = await eventually('installation acknowledged', async () => {
      const list = await eachform('publisher', 'installations', 'list', ...APP_ENV);
      const installations = prop(list, 'installations');
      const row = Array.isArray(installations) ? installations[0] : undefined;
      return prop(row, 'observed', 'generation') === generation ? row : undefined;
    });
    expect(prop(acknowledged, 'observed', 'artifact')).toBe(artifact);
    process.stdout.write(
      `M3 slice 1 digest chain: plan manifest ${planManifest}, artifact ${artifact}, generation ${generation}\n`,
    );
  });

  it('an authorized member navigates, lists, creates and edits', async () => {
    const { page, requests } = await signIn(browser, USERS.acmeSupervisor.email, stack.appUrl);
    await mainNav(page).getByRole('link', { name: 'Equipment needing attention' }).waitFor();
    await mainNav(page).getByRole('link', { name: 'Equipment', exact: true }).click();
    await page.waitForURL('**/custom/equipment');
    await page.getByText(JOB.title, { exact: true }).waitFor();

    await page.goto(`/custom/job-equipment?jobId=${JOB.id}`);
    await page.getByRole('heading', { name: 'Job equipment' }).waitFor();
    await page.getByLabel('Name').fill('Torque wrench');
    await page.getByLabel('Serial number').fill('TW-1042');
    await page.getByLabel('Status').selectOption('needs_attention');
    await page.getByLabel('Notes').fill('Calibration overdue');
    const submitted = page.waitForResponse((r) => r.url().endsWith('/api/eachform/page-submit'));
    await page.getByRole('button', { name: 'Add equipment' }).click();
    expect((await submitted).status()).toBe(200);
    await page.getByText('TW-1042', { exact: true }).waitFor();

    await page.getByRole('link', { name: 'Edit' }).click();
    await page.waitForURL('**/custom/equipment-edit?recordId=*');
    recordId = new URL(page.url()).searchParams.get('recordId') ?? '';
    await page.getByLabel('Status').selectOption('ok');
    await page.getByLabel('Notes').fill('Calibrated');
    const saved = page.waitForResponse((r) => r.url().endsWith('/api/eachform/page-submit'));
    await page.getByRole('button', { name: 'Save equipment' }).click();
    expect((await saved).status()).toBe(200);
    await waitForSaved(page, 'Save equipment');
    await page.getByRole('link', { name: "Back to the job's equipment" }).click();
    await page.waitForURL(`**/custom/job-equipment?jobId=${JOB.id}`);
    await page.getByText('Calibrated', { exact: true }).waitFor();
    expectAppOnly(requests);
    await page.context().close();

    expect(recordId).not.toBe('');
    expect(await storedRecords()).toEqual([
      expect.objectContaining({
        tenant: 'tenant-a',
        feature: FEATURE,
        collection: 'equipment',
        id: recordId,
        version: 2,
      }),
    ]);
  });

  it('without read and list, the pages that read are withheld and nothing can be read', async () => {
    await changeAndActivate(() => install('tenant-a', 'equipment=create,update'));
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    const absent = await notFound(cookie);
    expect(absent).toMatchObject({ status: 404, body: { error: 'not_found' } });
    // Every record page lists or reads, so each is withheld; so are reads and writes through them.
    expect(await pageRequest(cookie, 'equipment-attention', {})).toEqual(absent);
    expect(await pageRequest(cookie, 'job-equipment', { jobId: JOB.id })).toEqual(absent);
    expect(await pageRequest(cookie, 'equipment-edit', { recordId })).toEqual(absent);
    expect((await create(cookie, JOB.id, 'Ladder')).status).toBe(404);
    expect((await edit(cookie, recordId, 2, 'out_of_service')).status).toBe(404);
    // The jobs list page uses no collection and stays.
    expect((await pageRequest(cookie, 'equipment', {})).status).toBe(200);

    const { page, requests } = await signIn(browser, USERS.acmeSupervisor.email, stack.appUrl);
    await mainNav(page).getByRole('link', { name: 'Equipment', exact: true }).waitFor();
    expect(
      await mainNav(page).getByRole('link', { name: 'Equipment needing attention' }).count(),
    ).toBe(0);
    const response = await page.goto(`/custom/job-equipment?jobId=${JOB.id}`);
    expect(response?.status()).toBe(404);
    expectAppOnly(requests);
    await page.context().close();
    expect(await storedRecords()).toEqual([expect.objectContaining({ id: recordId, version: 2 })]);
  });

  it('without create and update, reading still works and every write is refused', async () => {
    await changeAndActivate(() => install('tenant-a', 'equipment=list,read'));
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    const absent = await notFound(cookie);
    // The cross-job list only lists: served, with the record.
    const attention = await pageRequest(cookie, 'equipment-attention', {});
    expect(attention.status).toBe(200);
    // Pages that create or update are withheld, and their writes refused.
    expect(await pageRequest(cookie, 'job-equipment', { jobId: JOB.id })).toEqual(absent);
    expect(await pageRequest(cookie, 'equipment-edit', { recordId })).toEqual(absent);
    expect((await create(cookie, JOB.id, 'Ladder')).status).toBe(404);
    expect((await edit(cookie, recordId, 2, 'needs_attention')).status).toBe(404);
    expect(await storedRecords()).toEqual([expect.objectContaining({ id: recordId, version: 2 })]);

    // Everything again for the rest of the run.
    await changeAndActivate(() => install('tenant-a', ALL_OPERATIONS));
    expect(
      listed((await pageRequest(cookie, 'job-equipment', { jobId: JOB.id })).body, 'items'),
    ).toEqual([expect.objectContaining({ id: recordId, version: 2 })]);
  });

  it('another tenant cannot reach tenant A’s records, even with the feature and known ids', async () => {
    // Tenant B gets the same feature with every operation.
    await changeAndActivate(() => install('tenant-b', ALL_OPERATIONS));
    const birch = await sessionCookie(USERS.birchSupervisor.email);
    const absent = await notFound(birch);
    // Its own pages work...
    expect((await pageRequest(birch, 'job-equipment', { jobId: BIRCH_JOB.id })).status).toBe(200);
    // ...but tenant A's record id and job id are the uniform not-found, reads and writes alike.
    expect(await pageRequest(birch, 'equipment-edit', { recordId })).toEqual(absent);
    expect(await pageRequest(birch, 'job-equipment', { jobId: JOB.id })).toEqual(absent);
    expect((await edit(birch, recordId, 2, 'out_of_service')).status).toBe(404);
    expect((await create(birch, JOB.id, 'Planted')).status).toBe(404);
    // Tenant A cannot name tenant B's job either.
    const acme = await sessionCookie(USERS.acmeSupervisor.email);
    expect(await pageRequest(acme, 'job-equipment', { jobId: BIRCH_JOB.id })).toEqual(
      await notFound(acme),
    );
    expect(await storedRecords()).toEqual([
      expect.objectContaining({ tenant: 'tenant-a', id: recordId, version: 2 }),
    ]);
  });

  it('withdrawal removes the pages once the runtime has the new generation, and keeps the records', async () => {
    await changeAndActivate(() =>
      eachform(
        'publisher',
        'disable',
        'tenant-a',
        FEATURE,
        ...APP_ENV,
        '--reason',
        'M3 withdrawal',
      ),
    );
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    const absent = await notFound(cookie);
    for (const [slug, context] of [
      ['equipment', {}],
      ['equipment-attention', {}],
      ['job-equipment', { jobId: JOB.id }],
      ['equipment-edit', { recordId }],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one page at a time
      expect({ slug, answer: await pageRequest(cookie, slug, context) }).toEqual({
        slug,
        answer: absent,
      });
    }
    expect((await edit(cookie, recordId, 2, 'out_of_service')).status).toBe(404);
    expect((await create(cookie, JOB.id, 'Late')).status).toBe(404);
    const { page, requests } = await signIn(browser, USERS.acmeSupervisor.email, stack.appUrl);
    expect(await mainNav(page).getByRole('link', { name: 'Equipment', exact: true }).count()).toBe(
      0,
    );
    const response = await page.goto('/custom/equipment');
    expect(response?.status()).toBe(404);
    expectAppOnly(requests);
    await page.context().close();

    // The records are the app's data: still there, unchanged.
    expect(await storedRecords()).toEqual([
      expect.objectContaining({ tenant: 'tenant-a', id: recordId, version: 2 }),
    ]);
    // Enabled again (same artifact, same grants): the same record reads back.
    await changeAndActivate(() => install('tenant-a', ALL_OPERATIONS));
    const back = await pageRequest(cookie, 'equipment-edit', { recordId });
    expect(back.status).toBe(200);
    expect(
      listed((await pageRequest(cookie, 'job-equipment', { jobId: JOB.id })).body, 'items'),
    ).toEqual([
      expect.objectContaining({
        id: recordId,
        version: 2,
        body: expect.objectContaining({ name: 'Torque wrench', notes: 'Calibrated' }),
      }),
    ]);
  });
});

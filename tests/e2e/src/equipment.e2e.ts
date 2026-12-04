// M2 slice 4: Equipment Management, a feature built from a trusted plan
// (eachform/plans/equipment-management.plan.json, lowered by `eachform plan build` in
// `refapp:runtime-config`), keeps its own records (the `equipment` collection, anchored to a job)
// and adds pages to add, edit and list them, with no app code of its own. The app registered,
// once, a `job-anchored` access class on its `custom.page` surface (its own job rules) and the
// page submit route. Installed for tenant A only, with the collection and its operations granted.
// Everyone the app's rules refuse gets its ordinary 404; the browser only ever talks to the app.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getPool } from '../../../apps/reference-field-service/src/server/db/client.ts';
import { call, e2e, JOBS, sessionCookie, storedRecords, USERS, useFreshData } from './harness.ts';
import { signIn as signInAs, waitForSaved } from './pages.ts';

useFreshData();

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser.close();
});

const signIn = (email: string) => signInAs(browser, email);

const FEATURE = 'equipment-management';
const JOB = JOBS.acmeCommercialHigh;
const OTHER_JOB = JOBS.acmeStandardHigh;

function browserHeaders(cookie: string, base = e2e().app): Record<string, string> {
  return { cookie, origin: base, 'sec-fetch-site': 'same-origin', 'x-eachform-request': '1' };
}

/** A browser-shaped request to the app's same-origin page route. */
function pageRequest(
  cookie: string,
  slug: string,
  pageContext: Record<string, string>,
  base = e2e().app,
) {
  return call('POST', '/api/eachform/pages', {
    base,
    body: { surface: 'custom.page', slug, pageContext },
    headers: browserHeaders(cookie, base),
  });
}

/** A browser-shaped request to the app's same-origin page submit route. */
function pageSubmit(
  cookie: string,
  body: {
    slug: string;
    pageContext: Record<string, string>;
    pageId?: string;
    formId: string;
    values: Record<string, unknown>;
    expectedVersion?: number;
    [extra: string]: unknown;
  },
  base = e2e().app,
) {
  const { slug, pageId, ...rest } = body;
  return call('POST', '/api/eachform/page-submit', {
    base,
    body: {
      surface: 'custom.page',
      slug,
      feature: FEATURE,
      pageId: pageId ?? slug,
      idempotencyKey: randomBytes(16).toString('hex'),
      ...rest,
    },
    headers: browserHeaders(cookie, base),
  });
}

/** Adds equipment to a job through the page submit route; returns the refreshed list. */
async function addEquipment(
  cookie: string,
  jobId: string,
  values: { name: string; serial: string; status: string; notes?: string },
) {
  const response = await pageSubmit(cookie, {
    slug: 'job-equipment',
    pageContext: { jobId },
    formId: 'add',
    values: { notes: '', ...values },
  });
  expect(response).toMatchObject({ status: 200 });
  return response;
}

interface Item {
  readonly id: string;
  readonly version: number;
  readonly body: Record<string, unknown>;
}

/** The records a page lists under data key `key`. */
function listed(body: unknown, key: string): Item[] {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a page-response body
  const page = (body as { page?: { panel: { data: Record<string, { items: Item[] }> } } }).page;
  return page?.panel.data[key]?.items ?? [];
}

async function jobEquipment(cookie: string, jobId: string, base = e2e().app): Promise<Item[]> {
  const response = await pageRequest(cookie, 'job-equipment', { jobId }, base);
  expect(response).toMatchObject({ status: 200 });
  return listed(response.body, 'items');
}

function mainNav(page: Page) {
  return page.getByRole('navigation').first();
}

/** Every request went to the app's origin; none to the runtime. */
function expectAppOnly(requests: readonly string[]): void {
  const origins = new Set(requests.map((url) => new URL(url).origin));
  expect([...origins]).toEqual([e2e().app]);
  expect(requests.some((url) => url.includes(new URL(e2e().runtimeUrl).host))).toBe(false);
}

describe('authorized members (tenant A supervisor and admin)', () => {
  it('adds and edits a job’s equipment through the feature’s pages', async () => {
    const { page, requests } = await signIn(USERS.acmeSupervisor.email);
    await mainNav(page).getByRole('link', { name: 'Equipment needing attention' }).waitFor();
    await mainNav(page).getByRole('link', { name: 'Equipment', exact: true }).click();
    await page.waitForURL('**/custom/equipment');
    await page.getByRole('heading', { name: 'Equipment', exact: true }).waitFor();
    await page.getByText(JOB.title, { exact: true }).waitFor();

    // Straight to the job's equipment page (the list links there per job).
    await page.goto(`/custom/job-equipment?jobId=${JOB.id}`);
    await page.getByRole('heading', { name: 'Job equipment' }).waitFor();
    await page.getByLabel('Name').fill('Torque wrench');
    await page.getByLabel('Serial number').fill('TW-1042');
    await page.getByLabel('Status').selectOption('needs_attention');
    await page.getByLabel('Notes').fill('Calibration overdue');
    const submitted = page.waitForResponse((r) => r.url().endsWith('/api/eachform/page-submit'));
    await page.getByRole('button', { name: 'Add equipment' }).click();
    expect((await submitted).status()).toBe(200);
    await page.getByText('Torque wrench', { exact: true }).waitFor();
    await page.getByText('TW-1042', { exact: true }).waitFor();

    // Edit it: the link opens the record's page, the form starts with its values.
    await page.getByRole('link', { name: 'Edit' }).click();
    await page.waitForURL('**/custom/equipment-edit?recordId=*');
    await page.getByRole('heading', { name: 'Edit equipment' }).waitFor();
    expect(await page.getByLabel('Serial number').inputValue()).toBe('TW-1042');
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

    // One record, in tenant A, for this feature and collection, written twice.
    expect(await storedRecords()).toEqual([
      expect.objectContaining({
        tenant: 'tenant-a',
        feature: FEATURE,
        collection: 'equipment',
        version: 2,
      }),
    ]);
  });

  it('lists equipment needing attention across jobs, from the navigation', async () => {
    const admin = await sessionCookie(USERS.acmeAdmin.email);
    await addEquipment(admin, JOB.id, { name: 'Ladder', serial: 'L-1', status: 'needs_attention' });
    await addEquipment(admin, OTHER_JOB.id, { name: 'Drill', serial: 'D-7', status: 'ok' });
    await addEquipment(admin, OTHER_JOB.id, {
      name: 'Multimeter',
      serial: 'M-3',
      status: 'needs_attention',
      notes: 'Cracked display',
    });

    const { page, requests } = await signIn(USERS.acmeAdmin.email);
    await mainNav(page).getByRole('link', { name: 'Equipment needing attention' }).click();
    await page.waitForURL('**/custom/equipment-attention');
    await page.getByText('Ladder', { exact: true }).waitFor();
    await page.getByText('Multimeter', { exact: true }).waitFor();
    expect(await page.getByText('Drill', { exact: true }).count()).toBe(0);
    expectAppOnly(requests);
    await page.context().close();

    // Each job's page lists only that job's equipment.
    expect((await jobEquipment(admin, JOB.id)).map((item) => item.body['name'])).toEqual([
      'Ladder',
    ]);
    expect((await jobEquipment(admin, OTHER_JOB.id)).map((item) => item.body['name'])).toEqual([
      'Drill',
      'Multimeter',
    ]);
  });
});

describe('invalid records and forged requests', () => {
  it('refuses an invalid record, a field the form does not have and identity in the body', async () => {
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    const invalid = await pageSubmit(cookie, {
      slug: 'job-equipment',
      pageContext: { jobId: JOB.id },
      formId: 'add',
      values: { name: 'Saw', serial: 'S-1', status: 'broken', notes: '' },
    });
    expect(invalid.status).toBe(422);
    expect(invalid.body).toMatchObject({
      code: 'invalid_values',
      errors: [{ field: 'status', message: 'Choose one of the options.' }],
    });
    // The record schema applies too: an empty name (minLength 1).
    const empty = await pageSubmit(cookie, {
      slug: 'job-equipment',
      pageContext: { jobId: JOB.id },
      formId: 'add',
      values: { name: '', serial: 'S-1', status: 'ok', notes: '' },
    });
    expect(empty.status).toBe(422);
    // The anchor is not a field: the browser cannot point a record at another job.
    const anchor = await pageSubmit(cookie, {
      slug: 'job-equipment',
      pageContext: { jobId: JOB.id },
      formId: 'add',
      values: { name: 'Saw', serial: 'S-1', status: 'ok', notes: '', jobId: OTHER_JOB.id },
    });
    expect(anchor.status).toBe(422);
    const forged = await pageSubmit(cookie, {
      slug: 'job-equipment',
      pageContext: { jobId: JOB.id },
      formId: 'add',
      values: { name: 'Saw', serial: 'S-1', status: 'ok', notes: '' },
      tenantId: 'tenant-b',
    });
    expect(forged.status).toBe(400);
    expect(await storedRecords()).toEqual([]);
  });

  it('refuses a stale version with the current record', async () => {
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    await addEquipment(cookie, JOB.id, { name: 'Ladder', serial: 'L-1', status: 'ok' });
    const [item] = await jobEquipment(cookie, JOB.id);
    if (!item) throw new Error('no item');
    const edit = (status: string) =>
      pageSubmit(cookie, {
        slug: 'equipment-edit',
        pageContext: { recordId: item.id },
        formId: 'item',
        values: { name: 'Ladder', serial: 'L-1', status, notes: '' },
        expectedVersion: 1,
      });
    expect((await edit('needs_attention')).status).toBe(200);
    const stale = await edit('out_of_service');
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      code: 'version_conflict',
      current: { version: 2, value: { status: 'needs_attention', jobId: JOB.id } },
    });
  });
});

describe('everyone else gets the uniform 404', () => {
  const cases = [
    ['a technician of the same organization', USERS.acmeTech1.email],
    ['a supervisor of another organization', USERS.birchSupervisor.email],
  ] as const;

  it.each(cases)('%s sees no entries, and the page URLs are 404s', async (_, email) => {
    const { page, requests } = await signIn(email);
    for (const name of ['Equipment', 'Equipment needing attention']) {
      // oxlint-disable-next-line no-await-in-loop -- two links
      expect(await mainNav(page).getByRole('link', { name, exact: true }).count()).toBe(0);
    }
    for (const url of [
      '/custom/equipment',
      '/custom/equipment-attention',
      `/custom/job-equipment?jobId=${JOB.id}`,
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one page at a time
      const response = await page.goto(url);
      expect({ url, status: response?.status() }).toEqual({ url, status: 404 });
    }
    expectAppOnly(requests);
    await page.context().close();
  });

  it.each(cases)('%s cannot read or write a record directly', async (_, email) => {
    const owner = await sessionCookie(USERS.acmeSupervisor.email);
    await addEquipment(owner, JOB.id, { name: 'Ladder', serial: 'L-1', status: 'ok' });
    const [item] = await jobEquipment(owner, JOB.id);
    if (!item) throw new Error('no item');

    const cookie = await sessionCookie(email);
    const unknown = await pageRequest(cookie, 'no-such-page', {});
    const read = await pageRequest(cookie, 'equipment-edit', { recordId: item.id });
    expect(read).toEqual(unknown);
    expect(read).toMatchObject({ status: 404, body: { error: 'not_found' } });
    const write = await pageSubmit(cookie, {
      slug: 'equipment-edit',
      pageContext: { recordId: item.id },
      formId: 'item',
      values: { name: 'Stolen', serial: 'L-1', status: 'ok', notes: '' },
      expectedVersion: 1,
    });
    expect(write.status).toBe(404);
    const create = await pageSubmit(cookie, {
      slug: 'job-equipment',
      pageContext: { jobId: JOB.id },
      formId: 'add',
      values: { name: 'Planted', serial: 'P-1', status: 'ok', notes: '' },
    });
    expect(create.status).toBe(404);
    // Nothing changed.
    expect(await storedRecords()).toEqual([expect.objectContaining({ id: item.id, version: 1 })]);
  });

  it('keeps tenant A’s pages from naming another organization’s job', async () => {
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    const other = await pageRequest(cookie, 'job-equipment', {
      jobId: JOBS.birchCommercialHigh.id,
    });
    expect(other).toEqual(await pageRequest(cookie, 'no-such-page', {}));
    const create = await pageSubmit(cookie, {
      slug: 'job-equipment',
      pageContext: { jobId: JOBS.birchCommercialHigh.id },
      formId: 'add',
      values: { name: 'Planted', serial: 'P-1', status: 'ok', notes: '' },
    });
    expect(create.status).toBe(404);
    // A record id that does not exist in tenant A is the same not-found.
    const missing = await pageRequest(cookie, 'equipment-edit', { recordId: 'no_such_record' });
    expect(missing).toEqual(await pageRequest(cookie, 'no-such-page', {}));
  });
});

describe('changes take effect on the next request', () => {
  it('loses access after a role downgrade, and write access once the job is completed', async () => {
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    await addEquipment(cookie, JOB.id, { name: 'Ladder', serial: 'L-1', status: 'ok' });
    const [item] = await jobEquipment(cookie, JOB.id);
    if (!item) throw new Error('no item');

    // The job is completed: equipment stays readable, but cannot be added or changed.
    await getPool().query(
      "UPDATE jobs SET status = 'completed', completed_at = now() WHERE id = $1",
      [JOB.id],
    );
    expect((await jobEquipment(cookie, JOB.id)).map((entry) => entry.id)).toEqual([item.id]);
    const add = await pageSubmit(cookie, {
      slug: 'job-equipment',
      pageContext: { jobId: JOB.id },
      formId: 'add',
      values: { name: 'Late', serial: 'X-1', status: 'ok', notes: '' },
    });
    expect(add.status).toBe(403);
    const edit = await pageSubmit(cookie, {
      slug: 'equipment-edit',
      pageContext: { recordId: item.id },
      formId: 'item',
      values: { name: 'Ladder', serial: 'L-1', status: 'out_of_service', notes: '' },
      expectedVersion: 1,
    });
    expect(edit.status).toBe(403);

    // Downgraded to technician: the same session gets the uniform 404 on the next request.
    await getPool().query(
      "UPDATE memberships SET role = 'technician' WHERE user_id = $1 AND tenant_id = $2",
      [USERS.acmeSupervisor.id, USERS.acmeSupervisor.tenantId],
    );
    const read = await pageRequest(cookie, 'equipment-edit', { recordId: item.id });
    expect(read).toMatchObject({ status: 404, body: { error: 'not_found' } });
    const write = await pageSubmit(cookie, {
      slug: 'equipment-edit',
      pageContext: { recordId: item.id },
      formId: 'item',
      values: { name: 'Ladder', serial: 'L-1', status: 'ok', notes: '' },
      expectedVersion: 1,
    });
    expect(write.status).toBe(404);
    expect(await storedRecords()).toEqual([expect.objectContaining({ id: item.id, version: 1 })]);
  });
});

// --- Restart ------------------------------------------------------------------------------------

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const APP_DIR = `${REPO}apps/reference-field-service`;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

async function waitFor(url: string, ok: (response: Response) => boolean): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- polling
      if (ok(await fetch(url, { signal: AbortSignal.timeout(2000) }))) return;
    } catch {
      // not up yet
    }
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${url} did not come up`);
}

/** A fresh runtime process and `next start` app on new ports, as after a restart of both. */
async function startStack(): Promise<{ app: string; stop: () => void }> {
  const [runtimePort, appPort] = await Promise.all([freePort(), freePort()]);
  const keyId = 'e2e-restart';
  const secret = randomBytes(32).toString('hex');
  const children: ChildProcess[] = [
    spawn(
      `${REPO}target/debug/eachform-runtime`,
      [
        'serve',
        '--config',
        `${REPO}target/refapp-runtime/eachform.local.json`,
        '--listen',
        `127.0.0.1:${runtimePort}`,
      ],
      { env: { PATH: process.env['PATH'] ?? '', EACHFORM_RUNTIME_KEYS: `${keyId}:${secret}` } },
    ),
  ];
  await waitFor(`http://127.0.0.1:${runtimePort}/v1/health`, (r) => r.ok);
  children.push(
    spawn(
      process.execPath,
      [`${APP_DIR}/node_modules/next/dist/bin/next`, 'start', '-p', String(appPort)],
      {
        cwd: APP_DIR,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          NEXT_TELEMETRY_DISABLED: '1',
          DATABASE_URL: e2e().databaseUrl,
          PORT: String(appPort),
          APP_ORIGIN: `http://localhost:${appPort}`,
          EACHFORM_RUNTIME_URL: `http://127.0.0.1:${runtimePort}`,
          EACHFORM_RUNTIME_KEY_ID: keyId,
          EACHFORM_RUNTIME_SECRET: secret,
        },
      },
    ),
  );
  const app = `http://localhost:${appPort}`;
  await waitFor(`${app}/login`, (r) => r.status === 200);
  return { app, stop: () => children.forEach((child) => child.kill('SIGTERM')) };
}

describe('records are the app’s data', () => {
  it('survive a restart of the app and the runtime', { timeout: 180_000 }, async () => {
    const first = await startStack();
    let names: unknown[];
    try {
      const cookie = await sessionCookie(USERS.acmeSupervisor.email);
      const created = await pageSubmit(
        cookie,
        {
          slug: 'job-equipment',
          pageContext: { jobId: JOB.id },
          formId: 'add',
          values: { name: 'Generator', serial: 'G-9', status: 'ok', notes: '' },
        },
        first.app,
      );
      expect(created).toMatchObject({ status: 200 });
    } finally {
      first.stop();
    }
    const second = await startStack();
    try {
      const cookie = await sessionCookie(USERS.acmeSupervisor.email);
      names = (await jobEquipment(cookie, JOB.id, second.app)).map((item) => item.body['name']);
    } finally {
      second.stop();
    }
    expect(names).toEqual(['Generator']);
  });
});

// M2 slice 4, phase B: Customer Issue Tracking, a second feature built only from a trusted plan
// (eachform/plans/customer-issue-tracking.plan.json) against the FieldOps integration frozen at
// the end of phase A: the same `custom.page` surface, `job-anchored` access class, page routes,
// catalog and contract, with no app code of its own. Its `issues` collection is anchored to a job;
// members log issues on a job and work them from an issue queue. Installed for tenant A only, next
// to Equipment Management and Scheduled jobs. Everyone the app's rules refuse gets its ordinary
// 404, one feature never reaches the other's records, and the browser only ever talks to the app.
// A new issue's status is fixed by the plan (`set: { status: { const: "open" } }` on the create
// view): the log form has no status control and a status sent with a new issue is refused.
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

const ISSUES = 'customer-issue-tracking';
const EQUIPMENT = 'equipment-management';
const JOB = JOBS.acmeCommercialHigh;
const OTHER_JOB = JOBS.acmeStandardHigh;

/** Every navigation entry tenant A's supervisors and admins get from the three plan features. */
const NAV_ENTRIES = [
  'Scheduled jobs',
  'Equipment',
  'Equipment needing attention',
  'Issue queue',
  'Issues by job',
];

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

/** A browser-shaped request to the app's same-origin page submit route (default: this feature). */
function pageSubmit(
  cookie: string,
  body: {
    slug: string;
    pageContext: Record<string, string>;
    feature?: string;
    pageId?: string;
    formId: string;
    values: Record<string, unknown>;
    expectedVersion?: number;
  },
  base = e2e().app,
) {
  const { slug, pageId, feature, ...rest } = body;
  return call('POST', '/api/eachform/page-submit', {
    base,
    body: {
      surface: 'custom.page',
      slug,
      feature: feature ?? ISSUES,
      pageId: pageId ?? slug,
      idempotencyKey: randomBytes(16).toString('hex'),
      ...rest,
    },
    headers: browserHeaders(cookie, base),
  });
}

/** What the log form asks for (no status: every new issue starts open). */
interface IssueValues {
  summary: string;
  details?: string;
  category: string;
  severity: string;
}

/** Logs an issue on a job through the job's issues page. */
async function logIssue(cookie: string, jobId: string, values: IssueValues, base = e2e().app) {
  const response = await pageSubmit(
    cookie,
    {
      slug: 'job-issues',
      pageContext: { jobId },
      formId: 'log',
      values: { details: '', ...values },
    },
    base,
  );
  expect(response).toMatchObject({ status: 200 });
  return response;
}

/** Changes an issue's status through its status page. */
function changeStatus(cookie: string, recordId: string, status: string, expectedVersion: number) {
  return pageSubmit(cookie, {
    slug: 'issue-status',
    pageContext: { recordId },
    formId: 'status',
    values: { status },
    expectedVersion,
  });
}

/** Adds equipment to a job through the Equipment feature's page. */
async function addEquipment(cookie: string, jobId: string, name: string) {
  const response = await pageSubmit(cookie, {
    feature: EQUIPMENT,
    slug: 'job-equipment',
    pageContext: { jobId },
    formId: 'add',
    values: { name, serial: `${name}-1`, status: 'needs_attention', notes: '' },
  });
  expect(response).toMatchObject({ status: 200 });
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

async function listOf(
  cookie: string,
  slug: string,
  key: string,
  pageContext: Record<string, string> = {},
  base = e2e().app,
): Promise<Item[]> {
  const response = await pageRequest(cookie, slug, pageContext, base);
  expect(response).toMatchObject({ status: 200 });
  return listed(response.body, key);
}

const jobIssues = (cookie: string, jobId: string, base = e2e().app) =>
  listOf(cookie, 'job-issues', 'items', { jobId }, base);

/** The summaries in the queue's two lists. */
async function queue(cookie: string): Promise<{ open: unknown[]; inProgress: unknown[] }> {
  const response = await pageRequest(cookie, 'issue-queue', {});
  expect(response).toMatchObject({ status: 200 });
  return {
    open: listed(response.body, 'open').map((item) => item.body['summary']),
    inProgress: listed(response.body, 'inprogress').map((item) => item.body['summary']),
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Form `id` of a page response's tree: its control names and its `createRecord`. */
function formOf(body: unknown, id: string): { controls: string[]; createRecord: unknown } {
  const page = isObject(body) ? body['page'] : undefined;
  const panel = isObject(page) ? page['panel'] : undefined;
  const stack: unknown[] = [
    isObject(panel) && isObject(panel['tree']) ? panel['tree']['root'] : null,
  ];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) stack.push(...node);
    if (!isObject(node)) continue;
    if (node['type'] === 'form' && node['id'] === id) {
      const children = Array.isArray(node['children']) ? node['children'] : [];
      const submit = node['submit'];
      return {
        controls: children.flatMap((child) =>
          isObject(child) && typeof child['name'] === 'string' ? [child['name']] : [],
        ),
        createRecord: isObject(submit) ? submit['createRecord'] : undefined,
      };
    }
    stack.push(...Object.values(node));
  }
  throw new Error(`no form ${id}`);
}

async function onlyItem(items: Promise<Item[]>): Promise<Item> {
  const all = await items;
  expect(all).toHaveLength(1);
  const [item] = all;
  if (!item) throw new Error('no item');
  return item;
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

/** Prints a refusal verbatim for the slice report (with E2E_VERBOSE=1, like the stack's logs). */
function evidence(label: string, value: unknown): void {
  if (process.env['E2E_VERBOSE'] === '1') {
    process.stderr.write(`[evidence] ${label}: ${JSON.stringify(value)}\n`);
  }
}

const unknownPage = (cookie: string) => pageRequest(cookie, 'no-such-page', {});

describe('authorized members (tenant A supervisor and admin)', () => {
  it('logs an issue on a job and works it from the queue in the browser', async () => {
    const { page, requests } = await signIn(USERS.acmeSupervisor.email);
    for (const name of NAV_ENTRIES) {
      // oxlint-disable-next-line no-await-in-loop -- one entry at a time
      await mainNav(page).getByRole('link', { name, exact: true }).waitFor();
    }

    // From "Issues by job" to the job's issues, and log one there.
    await mainNav(page).getByRole('link', { name: 'Issues by job', exact: true }).click();
    await page.waitForURL('**/custom/issues');
    await page.getByRole('heading', { name: 'Issues by job' }).waitFor();
    await page.locator(`a[href="/custom/job-issues?jobId=${JOB.id}"]`).click();
    await page.waitForURL(`**/custom/job-issues?jobId=${JOB.id}`);
    await page.getByRole('heading', { name: 'Job issues' }).waitFor();
    await page.getByLabel('Summary').fill('Scratched skylight frame');
    await page.getByLabel('Details').fill('Customer noticed scratches after the install');
    await page.getByLabel('Category').selectOption('damage');
    await page.getByLabel('Severity').selectOption('high');
    // No status control: the plan fixes a new issue's status to open.
    expect(await page.getByLabel('Status').count()).toBe(0);
    const logged = page.waitForResponse((r) => r.url().endsWith('/api/eachform/page-submit'));
    await page.getByRole('button', { name: 'Log issue' }).click();
    expect((await logged).status()).toBe(200);
    await page.getByText('Scratched skylight frame', { exact: true }).waitFor();
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    expect(await onlyItem(jobIssues(cookie, JOB.id))).toMatchObject({
      version: 1,
      body: { status: 'open' },
    });

    // The queue lists it as open; its status page moves it to in progress.
    await mainNav(page).getByRole('link', { name: 'Issue queue', exact: true }).click();
    await page.waitForURL('**/custom/issue-queue');
    await page.getByText('Scratched skylight frame', { exact: true }).waitFor();
    await page.getByRole('link', { name: 'Change status' }).click();
    await page.waitForURL('**/custom/issue-status?recordId=*');
    await page.getByRole('heading', { name: 'Issue', exact: true }).waitFor();
    await page.getByText('Customer noticed scratches after the install', { exact: true }).waitFor();
    expect(await page.getByLabel('Status').inputValue()).toBe('open');
    await page.getByLabel('Status').selectOption('in_progress');
    const started = page.waitForResponse((r) => r.url().endsWith('/api/eachform/page-submit'));
    await page.getByRole('button', { name: 'Update status' }).click();
    expect((await started).status()).toBe(200);
    await waitForSaved(page, 'Update status');
    await page.getByRole('link', { name: 'Back to the issue queue' }).click();
    await page.waitForURL('**/custom/issue-queue');
    await page.getByText('Scratched skylight frame', { exact: true }).waitFor();
    expect(await queue(cookie)).toEqual({ open: [], inProgress: ['Scratched skylight frame'] });

    // Resolved: it leaves the queue, and the job's issues show it as resolved.
    await page.getByRole('link', { name: 'Change status' }).click();
    await page.waitForURL('**/custom/issue-status?recordId=*');
    expect(await page.getByLabel('Status').inputValue()).toBe('in_progress');
    await page.getByLabel('Status').selectOption('resolved');
    const resolved = page.waitForResponse((r) => r.url().endsWith('/api/eachform/page-submit'));
    await page.getByRole('button', { name: 'Update status' }).click();
    expect((await resolved).status()).toBe(200);
    await waitForSaved(page, 'Update status');
    await page.getByRole('link', { name: 'Back to the issue queue' }).click();
    await page.waitForURL('**/custom/issue-queue');
    await page.getByRole('heading', { name: 'Issue queue' }).waitFor();
    expect(await page.getByText('Scratched skylight frame', { exact: true }).count()).toBe(0);
    await page.goto(`/custom/job-issues?jobId=${JOB.id}`);
    await page.getByText('Scratched skylight frame', { exact: true }).waitFor();
    await page.getByText('resolved', { exact: true }).waitFor();
    expectAppOnly(requests);
    await page.context().close();

    // One record, in tenant A, for this feature and collection, written three times.
    expect(await storedRecords()).toEqual([
      expect.objectContaining({
        tenant: 'tenant-a',
        feature: ISSUES,
        collection: 'issues',
        version: 3,
      }),
    ]);
    const [item] = await jobIssues(cookie, JOB.id);
    expect(item?.body).toEqual({
      jobId: JOB.id,
      summary: 'Scratched skylight frame',
      details: 'Customer noticed scratches after the install',
      category: 'damage',
      severity: 'high',
      status: 'resolved',
    });
  });

  it('queues open and in-progress issues across jobs; each job lists its own', async () => {
    const admin = await sessionCookie(USERS.acmeAdmin.email);
    await logIssue(admin, JOB.id, {
      summary: 'Invoice total wrong',
      category: 'billing',
      severity: 'medium',
    });
    await logIssue(admin, OTHER_JOB.id, {
      summary: 'Crew arrived late',
      category: 'schedule',
      severity: 'low',
    });
    await logIssue(admin, OTHER_JOB.id, {
      summary: 'Old complaint',
      category: 'other',
      severity: 'low',
    });
    // Every issue starts open; two of them move on through their status page.
    const bySummary = new Map(
      (await jobIssues(admin, OTHER_JOB.id)).map((item) => [item.body['summary'], item.id]),
    );
    const late = bySummary.get('Crew arrived late') ?? '';
    const old = bySummary.get('Old complaint') ?? '';
    expect((await changeStatus(admin, late, 'in_progress', 1)).status).toBe(200);
    expect((await changeStatus(admin, old, 'resolved', 1)).status).toBe(200);
    expect(await queue(admin)).toEqual({
      open: ['Invoice total wrong'],
      inProgress: ['Crew arrived late'],
    });
    expect((await jobIssues(admin, JOB.id)).map((item) => item.body['summary'])).toEqual([
      'Invoice total wrong',
    ]);
    expect((await jobIssues(admin, OTHER_JOB.id)).map((item) => item.body['summary'])).toEqual([
      'Crew arrived late',
      'Old complaint',
    ]);

    const { page, requests } = await signIn(USERS.acmeAdmin.email);
    await mainNav(page).getByRole('link', { name: 'Issue queue', exact: true }).click();
    await page.waitForURL('**/custom/issue-queue');
    await page.getByText('Invoice total wrong', { exact: true }).waitFor();
    await page.getByText('Crew arrived late', { exact: true }).waitFor();
    expect(await page.getByText('Old complaint', { exact: true }).count()).toBe(0);
    expectAppOnly(requests);
    await page.context().close();
  });

  it('coexists with Equipment Management and Scheduled jobs for tenant A', async () => {
    const admin = await sessionCookie(USERS.acmeAdmin.email);
    await addEquipment(admin, JOB.id, 'Ladder');
    await logIssue(admin, JOB.id, {
      summary: 'Ladder marks on wall',
      category: 'damage',
      severity: 'low',
    });

    const { page, requests } = await signIn(USERS.acmeAdmin.email);
    for (const name of NAV_ENTRIES) {
      // oxlint-disable-next-line no-await-in-loop -- one entry at a time
      expect(await mainNav(page).getByRole('link', { name, exact: true }).count()).toBe(1);
    }
    await mainNav(page).getByRole('link', { name: 'Equipment needing attention' }).click();
    await page.waitForURL('**/custom/equipment-attention');
    await page.getByText('Ladder', { exact: true }).waitFor();
    expect(await page.getByText('Ladder marks on wall', { exact: true }).count()).toBe(0);
    await page.goto(`/custom/job-equipment?jobId=${JOB.id}`);
    await page.getByRole('heading', { name: 'Job equipment' }).waitFor();
    await page.getByText('Ladder', { exact: true }).waitFor();
    expect(await page.getByText('Ladder marks on wall', { exact: true }).count()).toBe(0);
    await page.goto(`/custom/job-issues?jobId=${JOB.id}`);
    await page.getByText('Ladder marks on wall', { exact: true }).waitFor();
    expect(await page.getByText('Ladder', { exact: true }).count()).toBe(0);
    await mainNav(page).getByRole('link', { name: 'Scheduled jobs', exact: true }).click();
    await page.waitForURL('**/custom/scheduled-jobs');
    await page.getByText(JOBS.acmeCommercialLow.title, { exact: true }).waitFor();
    expectAppOnly(requests);
    await page.context().close();

    // Each record is stored under its own feature and collection.
    expect(
      (await storedRecords()).map(({ tenant, feature, collection }) => ({
        tenant,
        feature,
        collection,
      })),
    ).toEqual(
      expect.arrayContaining([
        { tenant: 'tenant-a', feature: ISSUES, collection: 'issues' },
        { tenant: 'tenant-a', feature: EQUIPMENT, collection: 'equipment' },
      ]),
    );
    expect(await storedRecords()).toHaveLength(2);
  });
});

describe('one feature cannot reach the other’s records', () => {
  it('refuses an equipment id on issue pages and an issue id on equipment pages', async () => {
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    await addEquipment(cookie, JOB.id, 'Ladder');
    await logIssue(cookie, JOB.id, {
      summary: 'Gutter dented',
      category: 'damage',
      severity: 'medium',
    });
    const equipment = await onlyItem(listOf(cookie, 'job-equipment', 'items', { jobId: JOB.id }));
    const issue = await onlyItem(jobIssues(cookie, JOB.id));
    const unknown = await unknownPage(cookie);

    // Reading: each record id through the other feature's record page is the unknown-page 404.
    const equipmentAsIssue = await pageRequest(cookie, 'issue-status', { recordId: equipment.id });
    expect(equipmentAsIssue).toEqual(unknown);
    const issueAsEquipment = await pageRequest(cookie, 'equipment-edit', { recordId: issue.id });
    expect(issueAsEquipment).toEqual(unknown);
    // The ids are real in their own feature.
    expect((await pageRequest(cookie, 'issue-status', { recordId: issue.id })).status).toBe(200);
    expect((await pageRequest(cookie, 'equipment-edit', { recordId: equipment.id })).status).toBe(
      200,
    );

    // Updating: each id submitted through the other feature's edit form.
    const issueFormOnEquipment = await changeStatus(cookie, equipment.id, 'resolved', 1);
    expect(issueFormOnEquipment.status).toBe(404);
    const equipmentFormOnIssue = await pageSubmit(cookie, {
      feature: EQUIPMENT,
      slug: 'equipment-edit',
      pageContext: { recordId: issue.id },
      formId: 'item',
      values: { name: 'Gutter', serial: 'G-1', status: 'ok', notes: '' },
      expectedVersion: 1,
    });
    expect(equipmentFormOnIssue.status).toBe(404);

    // Naming the other feature for a page, or the other page for a feature.
    const wrongFeature = await pageSubmit(cookie, {
      feature: EQUIPMENT,
      slug: 'issue-status',
      pageContext: { recordId: issue.id },
      formId: 'status',
      values: { status: 'resolved' },
      expectedVersion: 1,
    });
    expect(wrongFeature.status).toBe(404);
    const wrongPage = await pageSubmit(cookie, {
      slug: 'equipment-edit',
      pageContext: { recordId: equipment.id },
      formId: 'item',
      values: { name: 'Ladder', serial: 'Ladder-1', status: 'ok', notes: '' },
      expectedVersion: 1,
    });
    expect(wrongPage.status).toBe(404);

    // Creating: equipment values submitted to the issue form are not issue fields.
    const equipmentValues = await pageSubmit(cookie, {
      slug: 'job-issues',
      pageContext: { jobId: JOB.id },
      formId: 'log',
      values: { name: 'Drill', serial: 'D-7', status: 'ok', notes: '' },
    });
    expect(equipmentValues.status).toBe(422);
    evidence('cross-feature', {
      equipmentIdOnIssuePage: equipmentAsIssue,
      issueIdOnEquipmentPage: issueAsEquipment,
      issueFormOnEquipmentId: issueFormOnEquipment.text,
      equipmentFormOnIssueId: equipmentFormOnIssue.text,
      wrongFeature: wrongFeature.text,
      wrongPage: wrongPage.text,
      equipmentValuesToIssueForm: equipmentValues.text,
    });

    // Nothing changed, nothing was added, and each list holds only its own feature's record.
    expect(
      (await storedRecords()).map(({ feature, id, version }) => ({ feature, id, version })),
    ).toEqual(
      expect.arrayContaining([
        { feature: ISSUES, id: issue.id, version: 1 },
        { feature: EQUIPMENT, id: equipment.id, version: 1 },
      ]),
    );
    expect(await storedRecords()).toHaveLength(2);
    expect((await jobIssues(cookie, JOB.id)).map((item) => item.id)).toEqual([issue.id]);
    expect(await queue(cookie)).toEqual({ open: ['Gutter dented'], inProgress: [] });
  });
});

describe('a new issue’s status is the plan’s, not the member’s', () => {
  it('has no status control, stores open, and refuses a status sent with a new issue', async () => {
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    // The page the browser gets: the log form asks for four fields and fixes the status.
    const page = await pageRequest(cookie, 'job-issues', { jobId: JOB.id });
    expect(page.status).toBe(200);
    expect(formOf(page.body, 'log')).toEqual({
      controls: ['summary', 'details', 'category', 'severity'],
      createRecord: {
        collection: 'issues',
        set: { jobId: { bind: 'slot.jobId' }, status: 'open' },
      },
    });

    await logIssue(cookie, JOB.id, {
      summary: 'Cracked tile',
      category: 'damage',
      severity: 'low',
    });
    const issue = await onlyItem(jobIssues(cookie, JOB.id));
    expect(issue).toMatchObject({
      version: 1,
      body: {
        jobId: JOB.id,
        summary: 'Cracked tile',
        category: 'damage',
        severity: 'low',
        status: 'open',
      },
    });
    expect(await queue(cookie)).toEqual({ open: ['Cracked tile'], inProgress: [] });

    // A status sent directly with a new issue is not a field of the form: the whole submit is
    // refused (whatever the value, the fixed one included), and nothing is stored.
    const direct: Record<string, Awaited<ReturnType<typeof pageSubmit>>> = {};
    for (const status of ['open', 'in_progress', 'resolved']) {
      // oxlint-disable-next-line no-await-in-loop -- one submit at a time
      direct[status] = await pageSubmit(cookie, {
        slug: 'job-issues',
        pageContext: { jobId: JOB.id },
        formId: 'log',
        values: { summary: 'Planted', details: '', category: 'other', severity: 'low', status },
      });
    }
    evidence(
      'status sent with a new issue',
      Object.fromEntries(
        Object.entries(direct).map(([name, r]) => [name, `${r.status} ${r.text}`]),
      ),
    );
    for (const [status, response] of Object.entries(direct)) {
      expect({ status, response: response.status }).toEqual({ status, response: 422 });
      expect(response.body).toMatchObject({ code: 'invalid_values', title: 'Invalid values' });
      expect(response.body).not.toHaveProperty('errors');
    }
    expect(await storedRecords()).toEqual([expect.objectContaining({ id: issue.id, version: 1 })]);
  });
});

describe('invalid records and stale versions', () => {
  it('rejects invalid issues with 422 and stores nothing', async () => {
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    const valid: IssueValues & { details: string } = {
      summary: 'Leaking joint',
      details: '',
      category: 'quality',
      severity: 'high',
    };
    const log = (values: Record<string, unknown>) =>
      pageSubmit(cookie, {
        slug: 'job-issues',
        pageContext: { jobId: JOB.id },
        formId: 'log',
        values,
      });
    const { summary: _summary, ...withoutSummary } = valid;
    const cases = {
      badSeverity: await log({ ...valid, severity: 'urgent' }),
      badCategory: await log({ ...valid, category: 'noise' }),
      missingSummary: await log(withoutSummary),
      emptySummary: await log({ ...valid, summary: '' }),
      longSummary: await log({ ...valid, summary: 'x'.repeat(121) }),
      anchorAsField: await log({ ...valid, jobId: OTHER_JOB.id }),
    };
    evidence(
      'invalid issues',
      Object.fromEntries(Object.entries(cases).map(([name, r]) => [name, `${r.status} ${r.text}`])),
    );
    for (const [name, response] of Object.entries(cases)) {
      expect({ name, status: response.status }).toEqual({ name, status: 422 });
    }
    expect(cases.badSeverity.body).toMatchObject({
      code: 'invalid_values',
      errors: [{ field: 'severity', message: 'Choose one of the options.' }],
    });
    expect(cases.longSummary.body).toMatchObject({
      errors: [{ field: 'summary', message: 'Must be at most 120 characters.' }],
    });
    // Over the protocol's text bound (10,000 code points, `submit-request` field values, raised
    // for long text in E5-1) the request itself is malformed: 400 before any field is looked at.
    const longDetails = await log({ ...valid, details: 'x'.repeat(10_001) });
    evidence('over the text bound', `${longDetails.status} ${longDetails.text}`);
    expect(longDetails).toMatchObject({ status: 400, body: { code: 'bad_request' } });
    expect(await storedRecords()).toEqual([]);

    // A bad status on the status page, too.
    await logIssue(cookie, JOB.id, valid);
    const issue = await onlyItem(jobIssues(cookie, JOB.id));
    const badChange = await changeStatus(cookie, issue.id, 'reopened', 1);
    expect(badChange.status).toBe(422);
    expect(await storedRecords()).toEqual([expect.objectContaining({ id: issue.id, version: 1 })]);
  });

  it('refuses a stale version with the current record', async () => {
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    await logIssue(cookie, JOB.id, {
      summary: 'Loose cable tie',
      category: 'quality',
      severity: 'low',
    });
    const issue = await onlyItem(jobIssues(cookie, JOB.id));
    expect((await changeStatus(cookie, issue.id, 'in_progress', 1)).status).toBe(200);
    const stale = await changeStatus(cookie, issue.id, 'resolved', 1);
    evidence('stale', `${stale.status} ${stale.text}`);
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      code: 'version_conflict',
      current: { version: 2, value: { status: 'in_progress', jobId: JOB.id } },
    });
  });
});

describe('everyone else gets the uniform 404', () => {
  const cases = [
    ['a technician of the same organization', USERS.acmeTech1.email],
    ['a supervisor of another organization', USERS.birchSupervisor.email],
  ] as const;

  it.each(cases)('%s sees no entries, and the page URLs are 404s', async (_, email) => {
    const owner = await sessionCookie(USERS.acmeSupervisor.email);
    await logIssue(owner, JOB.id, {
      summary: 'Noisy inverter',
      category: 'quality',
      severity: 'medium',
    });
    const issue = await onlyItem(jobIssues(owner, JOB.id));

    const { page, requests } = await signIn(email);
    for (const name of NAV_ENTRIES) {
      // oxlint-disable-next-line no-await-in-loop -- one entry at a time
      expect(await mainNav(page).getByRole('link', { name, exact: true }).count()).toBe(0);
    }
    for (const url of [
      '/custom/issue-queue',
      '/custom/issues',
      `/custom/job-issues?jobId=${JOB.id}`,
      `/custom/issue-status?recordId=${issue.id}`,
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one page at a time
      const response = await page.goto(url);
      expect({ url, status: response?.status() }).toEqual({ url, status: 404 });
    }
    expectAppOnly(requests);
    await page.context().close();
  });

  it.each(cases)('%s cannot read, create or update an issue directly', async (_, email) => {
    const owner = await sessionCookie(USERS.acmeSupervisor.email);
    await logIssue(owner, JOB.id, {
      summary: 'Noisy inverter',
      category: 'quality',
      severity: 'medium',
    });
    const issue = await onlyItem(jobIssues(owner, JOB.id));

    const cookie = await sessionCookie(email);
    const unknown = await unknownPage(cookie);
    // Read by known id, the queue and the job's list: the unknown-page answer.
    const read = await pageRequest(cookie, 'issue-status', { recordId: issue.id });
    expect(read).toEqual(unknown);
    expect(read).toMatchObject({ status: 404, body: { error: 'not_found' } });
    expect(await pageRequest(cookie, 'issue-queue', {})).toEqual(unknown);
    expect(await pageRequest(cookie, 'job-issues', { jobId: JOB.id })).toEqual(unknown);
    const update = await changeStatus(cookie, issue.id, 'resolved', 1);
    expect(update.status).toBe(404);
    const create = await pageSubmit(cookie, {
      slug: 'job-issues',
      pageContext: { jobId: JOB.id },
      formId: 'log',
      values: {
        summary: 'Planted',
        details: '',
        category: 'other',
        severity: 'low',
      },
    });
    expect(create.status).toBe(404);
    evidence(`direct access (${email})`, {
      read,
      update: update.text,
      create: create.text,
    });
    expect(await storedRecords()).toEqual([expect.objectContaining({ id: issue.id, version: 1 })]);
  });

  it('keeps tenant A’s issue pages from naming another organization’s job', async () => {
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    const unknown = await unknownPage(cookie);
    const other = await pageRequest(cookie, 'job-issues', { jobId: JOBS.birchCommercialHigh.id });
    expect(other).toEqual(unknown);
    const create = await pageSubmit(cookie, {
      slug: 'job-issues',
      pageContext: { jobId: JOBS.birchCommercialHigh.id },
      formId: 'log',
      values: {
        summary: 'Planted',
        details: '',
        category: 'other',
        severity: 'low',
      },
    });
    expect(create.status).toBe(404);
    const missing = await pageRequest(cookie, 'issue-status', { recordId: 'no_such_record' });
    expect(missing).toEqual(unknown);
    expect(await storedRecords()).toEqual([]);
  });
});

describe('changes take effect on the next request', () => {
  it('stops status changes once the job is completed, and everything after a downgrade', async () => {
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    await logIssue(cookie, JOB.id, {
      summary: 'Missing warranty papers',
      category: 'other',
      severity: 'low',
    });
    const issue = await onlyItem(jobIssues(cookie, JOB.id));

    // The app's job rule (the access class): a completed job's issues stay readable, but are no
    // longer logged or changed.
    await getPool().query(
      "UPDATE jobs SET status = 'completed', completed_at = now() WHERE id = $1",
      [JOB.id],
    );
    expect((await jobIssues(cookie, JOB.id)).map((item) => item.id)).toEqual([issue.id]);
    const completedChange = await changeStatus(cookie, issue.id, 'in_progress', 1);
    expect(completedChange.status).toBe(403);
    const completedLog = await pageSubmit(cookie, {
      slug: 'job-issues',
      pageContext: { jobId: JOB.id },
      formId: 'log',
      values: { summary: 'Late', details: '', category: 'other', severity: 'low' },
    });
    expect(completedLog.status).toBe(403);
    // Another job of the organization is still open: its issues can be logged and changed.
    await logIssue(cookie, OTHER_JOB.id, {
      summary: 'Panel smudged',
      category: 'quality',
      severity: 'low',
    });
    const other = await onlyItem(jobIssues(cookie, OTHER_JOB.id));
    expect((await changeStatus(cookie, other.id, 'in_progress', 1)).status).toBe(200);

    // Downgraded to technician: the same session gets the uniform 404 on the next request.
    await getPool().query(
      "UPDATE memberships SET role = 'technician' WHERE user_id = $1 AND tenant_id = $2",
      [USERS.acmeSupervisor.id, USERS.acmeSupervisor.tenantId],
    );
    const unknown = await unknownPage(cookie);
    expect(await pageRequest(cookie, 'issue-status', { recordId: other.id })).toEqual(unknown);
    expect(await pageRequest(cookie, 'issue-queue', {})).toEqual(unknown);
    expect((await changeStatus(cookie, other.id, 'resolved', 2)).status).toBe(404);
    const downgradedLog = await pageSubmit(cookie, {
      slug: 'job-issues',
      pageContext: { jobId: OTHER_JOB.id },
      formId: 'log',
      values: { summary: 'After', details: '', category: 'other', severity: 'low' },
    });
    expect(downgradedLog.status).toBe(404);
    expect(
      (await storedRecords())
        .map(({ id, version }) => ({ id, version }))
        .toSorted((a, b) => a.id.localeCompare(b.id)),
    ).toEqual(
      [
        { id: issue.id, version: 1 },
        { id: other.id, version: 2 },
      ].toSorted((a, b) => a.id.localeCompare(b.id)),
    );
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

describe('issues are the app’s data', () => {
  it('survive a restart of the app and the runtime', { timeout: 180_000 }, async () => {
    const first = await startStack();
    try {
      const cookie = await sessionCookie(USERS.acmeSupervisor.email);
      await logIssue(
        cookie,
        JOB.id,
        { summary: 'Shade cloth torn', category: 'damage', severity: 'medium' },
        first.app,
      );
    } finally {
      first.stop();
    }
    const second = await startStack();
    let summaries: unknown[];
    try {
      const cookie = await sessionCookie(USERS.acmeSupervisor.email);
      summaries = (await jobIssues(cookie, JOB.id, second.app)).map(
        (item) => `${String(item.body['summary'])} (${String(item.body['status'])})`,
      );
    } finally {
      second.stop();
    }
    expect(summaries).toEqual(['Shade cloth torn (open)']);
  });
});

// Replaceable regions (ADR-0031): a tenant reshapes a host screen, not only adds to it. The job
// page's main column is the job.details.main region; tenant-a gets job-workbench, a layout
// authored as a feature plan (the inspection checklist first, the feature's own equipment list
// beside it, photos below, no details card) and built into an ordinary bundle the runtime
// verifies, on this suite's own stack (src/regions/stack.ts). The host has no code for it.
//
// (a) tenant-a sees the reshaped region, the host's forms still work in it and the browser talks
// only to the app; (b) tenant-b is unaffected; (c) a technician the host forbids the job gets a
// 404 and no data, also from the slot route directly, and an allowed technician keeps the host's
// own operation limits inside the reshape; (d) removing the installation restores the default,
// as does a runtime outage; (e) the runtime refuses two layouts of one region for one tenant,
// and the page falls back to the default; (f) the layout and its records come only with the
// server-rendered page, and hiding a card is presentation only.
//
// E2E_REGION_SHOTS=<dir> also saves screenshots under <dir>/{before,after}/.
import { mkdir } from 'node:fs/promises';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { e2e, JOBS, sessionCookie, slotRequest, USERS, useFreshData } from './harness.ts';
import { openJob, signIn } from './pages.ts';
import { REGION } from './regions/fixture.ts';
import { startRegionStack, type RegionStack } from './regions/stack.ts';

useFreshData();

const JOB = JOBS.acmeCommercialHigh.id;
const SHOTS = process.env['E2E_REGION_SHOTS'];
const RESHAPED = ['block:jobChecklist', 'content', 'block:jobPhotos'];

let browser: Browser;
let stack: RegionStack;

beforeAll(async () => {
  [browser, stack] = await Promise.all([chromium.launch(), startRegionStack(e2e().databaseUrl)]);
  if (SHOTS !== undefined) {
    await mkdir(`${SHOTS}/before`, { recursive: true });
    await mkdir(`${SHOTS}/after`, { recursive: true });
  }
});

afterAll(async () => {
  await browser.close();
  stack.close();
});

/** The region cells in layout order (`block:<name>` / `content`); none for the default. */
async function cells(page: Page): Promise<string[]> {
  const nodes = await page.locator('[data-region-cell]').all();
  return Promise.all(
    nodes.map(async (node) => (await node.getAttribute('data-region-cell')) ?? ''),
  );
}

/** The main column's card titles, in page order. */
function mainTitles(page: Page): Promise<string[]> {
  return page.locator('.lg\\:col-span-2 h2').allTextContents();
}

async function shoot(page: Page, name: string): Promise<void> {
  if (SHOTS === undefined) return;
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

async function open(email: string, jobId: string = JOB, width = 1280) {
  const session = await signIn(browser, email, stack.app);
  await session.page.setViewportSize({ width, height: 900 });
  await openJob(session.page, jobId);
  return session;
}

/** Reopens the job until its cells are `expected` (a reload takes effect within moments). */
async function cellsBecome(page: Page, expected: readonly string[]): Promise<string[]> {
  const deadline = Date.now() + 30_000;
  let now = await cells(page);
  while (JSON.stringify(now) !== JSON.stringify(expected) && Date.now() < deadline) {
    // The region is resolved with the page; the sidebar's slot may answer 503 while the runtime
    // holds a refused configuration, so only the main column is awaited.
    // oxlint-disable-next-line no-await-in-loop -- reopening until the change is live
    await page.goto(`/jobs/${JOB}`);
    // oxlint-disable-next-line no-await-in-loop -- reopening until the change is live
    await page.locator('.lg\\:col-span-2 h2').first().waitFor();
    // oxlint-disable-next-line no-await-in-loop -- reopening until the change is live
    now = await cells(page);
  }
  return now;
}

const DEFAULT_TITLES = ['Details', 'Photos (3)', 'Inspection'];

describe('a tenant-authored layout of the job page', () => {
  it('(a) shows tenant-a the layout, with the host’s forms working inside it', async () => {
    await stack.install([{ tenantId: 'tenant-a', feature: 'job-workbench' }]);
    const { page, requests } = await open(USERS.acmeSupervisor.email);
    expect(await cells(page)).toEqual(RESHAPED);
    // The details card is hidden; the feature's list sits beside the inspection card.
    expect(await mainTitles(page)).toEqual(['Inspection', 'Photos (3)']);
    expect(
      await page
        .getByRole('term')
        .filter({ hasText: /^Scheduled for$/ })
        .count(),
    ).toBe(0);
    await page.getByText('Equipment on site').waitFor();
    // Host operations keep the host's own rules: a supervisor may verify photos and approve.
    expect(await page.getByRole('button', { name: 'Verify photo' }).count()).toBe(1);
    await shoot(page, 'after/desktop-reshaped');

    // The host's own form in a reshaped card still runs the host's server action.
    await page.getByRole('button', { name: 'Approve job' }).click();
    await page.getByText(/^Approved by /).waitFor();
    await openJob(page, JOB);
    expect(await cells(page)).toEqual(RESHAPED);

    // Every request went to the app; the region needs no browser request of its own (it is
    // resolved with the page, its data read on the server): the only Eachform calls are the
    // sidebar slot's and the host form's.
    expect([...new Set(requests.map((url) => new URL(url).origin))]).toEqual([stack.app]);
    expect(
      new Set(
        requests
          .filter((url) => url.includes('/api/eachform/'))
          .map((url) => new URL(url).pathname),
      ),
    ).toEqual(new Set(['/api/eachform/slots']));
    await page.context().close();

    const phone = await open(USERS.acmeSupervisor.email, JOB, 390);
    expect(await cells(phone.page)).toEqual(RESHAPED);
    const sideways: unknown = await phone.page.evaluate(
      'document.documentElement.scrollWidth - window.innerWidth',
    );
    expect(Number(sideways)).toBeLessThanOrEqual(0);
    await shoot(phone.page, 'after/phone-reshaped');
    await phone.page.context().close();
  });

  it('(b) leaves tenant-b on the default page', async () => {
    await stack.install([{ tenantId: 'tenant-a', feature: 'job-workbench' }]);
    const { page } = await open(USERS.birchSupervisor.email, JOBS.birchCommercialHigh.id);
    expect(await cells(page)).toEqual([]);
    expect(await mainTitles(page)).toEqual([
      'Details',
      expect.stringMatching(/^Photos/),
      'Inspection',
    ]);
    expect(await page.getByText('Equipment on site').count()).toBe(0);
    await shoot(page, 'after/desktop-other-tenant');
    await page.context().close();
  });

  it('(c) gives a technician the host forbids the job no page and no region data', async () => {
    await stack.install([{ tenantId: 'tenant-a', feature: 'job-workbench' }]);
    const denied = await signIn(browser, USERS.acmeTech2.email, stack.app);
    const response = await denied.page.goto(`/jobs/${JOB}`);
    expect(response?.status()).toBe(404);
    const html = await denied.page.content();
    expect(html).not.toContain(JOBS.acmeCommercialHigh.customerName);
    expect(html).not.toContain('Equipment on site');
    await denied.page.context().close();

    // Straight to the slot route: nothing about the job comes back (the layout's records are
    // served only with a page the host lets this person open; see (f)).
    const cookie = await sessionCookie(USERS.acmeTech2.email);
    const direct = await slotRequest(
      cookie,
      { slot: REGION, slotContext: { jobId: JOB } },
      { base: stack.app },
    );
    expect(direct.status).toBe(200);
    expect(direct.body).toEqual({ panels: [] });

    // The assigned technician gets the reshape, with the host's limits for technicians.
    const allowed = await open(USERS.acmeTech1.email);
    expect(await cells(allowed.page)).toEqual(RESHAPED);
    expect(await allowed.page.getByRole('button', { name: 'Verify photo' }).count()).toBe(0);
    expect(await allowed.page.getByRole('button', { name: 'Approve job' }).count()).toBe(0);
    await allowed.page.getByRole('button', { name: 'Mark checklist complete' }).waitFor();
    await allowed.page.context().close();
  });

  it('(d) restores the default when the layout is uninstalled or the runtime is down', async () => {
    await stack.install([]);
    const before = await open(USERS.acmeSupervisor.email);
    expect(await cells(before.page)).toEqual([]);
    expect(await mainTitles(before.page)).toEqual(DEFAULT_TITLES);
    await shoot(before.page, 'before/desktop-default');
    await before.page.context().close();
    const phone = await open(USERS.acmeSupervisor.email, JOB, 390);
    await shoot(phone.page, 'before/phone-default');
    await phone.page.context().close();

    await stack.install([{ tenantId: 'tenant-a', feature: 'job-workbench' }]);
    const reshaped = await open(USERS.acmeSupervisor.email);
    expect(await mainTitles(reshaped.page)).toEqual(['Inspection', 'Photos (3)']);
    await stack.install([]);
    await openJob(reshaped.page, JOB);
    expect(await cells(reshaped.page)).toEqual([]);
    expect(await mainTitles(reshaped.page)).toEqual(DEFAULT_TITLES);
    await shoot(reshaped.page, 'after/desktop-disabled-default');
    await reshaped.page.context().close();

    // The shared stack's app whose runtime nobody listens on: the page still renders, default.
    const down = await signIn(browser, USERS.acmeSupervisor.email, e2e().downApp);
    await down.page.goto(`/jobs/${JOB}`);
    expect(await mainTitles(down.page)).toEqual(DEFAULT_TITLES);
    await down.page.context().close();
  });

  it('(e) refuses two layouts of one region for one tenant, and falls back to the default', async () => {
    await stack.install([{ tenantId: 'tenant-a', feature: 'photo-review' }]);
    const { page } = await open(USERS.acmeSupervisor.email);
    expect(await cells(page)).toEqual(['block:jobPhotos', 'block:jobSummary']);

    // A configuration with a second layout of the region for tenant-a does not load: the runtime
    // never picks one by install order, and the page shows the host's default meanwhile.
    await stack.refuse([
      { tenantId: 'tenant-a', feature: 'job-workbench' },
      { tenantId: 'tenant-a', feature: 'photo-review' },
    ]);
    expect(await cellsBecome(page, [])).toEqual([]);
    expect(await mainTitles(page)).toEqual(DEFAULT_TITLES);

    await stack.install([{ tenantId: 'tenant-a', feature: 'photo-review' }]);
    expect(await cellsBecome(page, ['block:jobPhotos', 'block:jobSummary'])).toEqual([
      'block:jobPhotos',
      'block:jobSummary',
    ]);
    await page.context().close();
  });

  it('(f) serves the layout only with the page, and hiding is presentation only', async () => {
    await stack.install([{ tenantId: 'tenant-a', feature: 'job-workbench' }]);
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    // The browser cannot fetch the layout or its records on its own, even for a supervisor who
    // sees it: the slot route refuses a query outside a page surface, and the region's records
    // are read only through its access classes while the server renders the page.
    const served = await slotRequest(
      cookie,
      { slot: REGION, slotContext: { jobId: JOB } },
      { base: stack.app },
    );
    expect(served.status).toBe(200);
    expect(served.body).toEqual({ panels: [] });
    // The hidden details card is not sent to the supervisor, but hiding is no permission: an
    // admin (who previews drafts from Studio) still gets every card, and anyone who may read the
    // job's details still reads them wherever the host shows them.
    const supervisorPage = await fetch(`${stack.app}/jobs/${JOB}`, { headers: { cookie } });
    const supervisorHtml = await supervisorPage.text();
    expect(supervisorHtml).toContain('Equipment on site');
    expect(supervisorHtml).not.toContain('Scheduled for');
    const admin = await sessionCookie(USERS.acmeAdmin.email);
    const adminPage = await fetch(`${stack.app}/jobs/${JOB}`, { headers: { cookie: admin } });
    expect(await adminPage.text()).toContain('Scheduled for');
  });
});

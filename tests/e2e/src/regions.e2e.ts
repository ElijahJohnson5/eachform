// E6-x region experiment (docs/phase4/e6x-region-experiment.md, ADR-0031 tentative): can a
// tenant reshape a host screen, not only add to it? The job page's main column is the
// job.details.main region; tenant-a gets the job-workbench replacement (its inspection card
// first, its own equipment panel beside it, photos below, no details card) through an ordinary
// runtime installation on the experiment's own stack (src/regions/stack.ts).
//
// (a) tenant-a sees the reshaped region and can use both the host's and the feature's forms in
// it; (b) tenant-b is unaffected; (c) a technician the host forbids the job gets a 404 and no
// data, also from the slot route directly, and an allowed technician keeps the host's own
// operation limits inside the reshape; (d) removing the installation restores the default, as
// does a runtime outage; (e) two replacements for one region and tenant apply neither; (f) the
// browser only talks to the app, and what the region sends carries no host data beyond what the
// blocks render.
//
// E2E_REGION_SHOTS=<dir> also saves screenshots under <dir>/{before,after}/.
import { mkdir } from 'node:fs/promises';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { e2e, JOBS, sessionCookie, slotRequest, USERS, useFreshData } from './harness.ts';
import { openJob, signIn } from './pages.ts';
import { startRegionStack, type RegionStack } from './regions/stack.ts';

useFreshData();

const JOB = JOBS.acmeCommercialHigh.id;
const SHOTS = process.env['E2E_REGION_SHOTS'];
const REGION = 'job.details.main';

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

/** The region cells in layout order (`block:<name>` / `panel:<id>`); none for the default. */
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

const DEFAULT_TITLES = ['Details', 'Photos (3)', 'Inspection'];

describe('a reshaped job page (E6-x)', () => {
  it('(a, f) shows tenant-a the replacement, with both forms working inside it', async () => {
    await stack.install([{ tenantId: 'tenant-a', feature: 'job-workbench' }]);
    const { page, requests } = await open(USERS.acmeSupervisor.email);
    expect(await cells(page)).toEqual(['block:jobChecklist', 'panel:equipment', 'block:jobPhotos']);
    // The details card is hidden; the feature's panel sits between the host's cards.
    expect(await mainTitles(page)).toEqual(['Inspection', 'Photos (3)']);
    expect(
      await page
        .getByRole('term')
        .filter({ hasText: /^Scheduled for$/ })
        .count(),
    ).toBe(0);
    await page.getByText('Equipment on site').waitFor();
    await page.getByText('Commercial job: list every serialised item').waitFor();
    // Host operations keep the host's own rules: a supervisor may verify photos and approve.
    expect(await page.getByRole('button', { name: 'Verify photo' }).count()).toBe(1);
    await shoot(page, 'after/desktop-reshaped');

    // The feature's form saves through the region (a slot) with the host's record rule.
    await page.getByLabel('Equipment, one item per line').fill('Torque wrench\nIV curve tracer');
    await page.getByLabel('Condition').selectOption('ready');
    await page.getByRole('button', { name: 'Save equipment' }).click();
    await page.getByRole('status').filter({ hasText: 'Saved.' }).waitFor();
    // And the host's own form in a reshaped card still runs the host's server action.
    await page.getByRole('button', { name: 'Approve job' }).click();
    await page.getByText(/^Approved by /).waitFor();
    await openJob(page, JOB);
    expect(await page.getByLabel('Equipment, one item per line').inputValue()).toBe(
      'Torque wrench\nIV curve tracer',
    );
    await shoot(page, 'after/desktop-reshaped-saved');

    // (f) Every request went to the app; the region needs no browser request of its own (it is
    // resolved with the page), only the feature's own submit.
    expect([...new Set(requests.map((url) => new URL(url).origin))]).toEqual([stack.app]);
    expect(requests.filter((url) => url.endsWith('/api/eachform/submit'))).toHaveLength(1);
    await page.context().close();

    const phone = await open(USERS.acmeSupervisor.email, JOB, 390);
    expect(await cells(phone.page)).toEqual([
      'block:jobChecklist',
      'panel:equipment',
      'block:jobPhotos',
    ]);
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

    // Straight to the slot route: the runtime serves the panel, the host withholds it (jobs.get
    // and the job's records both refuse), so nothing about the job comes back.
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
    expect(await cells(allowed.page)).toEqual([
      'block:jobChecklist',
      'panel:equipment',
      'block:jobPhotos',
    ]);
    expect(await allowed.page.getByRole('button', { name: 'Verify photo' }).count()).toBe(0);
    expect(await allowed.page.getByRole('button', { name: 'Approve job' }).count()).toBe(0);
    await allowed.page.getByRole('button', { name: 'Mark checklist complete' }).waitFor();
    await allowed.page.context().close();
  });

  it('(d) restores the default when the replacement is uninstalled or the runtime is down', async () => {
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

  it('(e) applies neither of two replacements for one region and tenant', async () => {
    await stack.install([
      { tenantId: 'tenant-a', feature: 'job-workbench' },
      { tenantId: 'tenant-a', feature: 'photo-review' },
    ]);
    const { page } = await open(USERS.acmeSupervisor.email);
    expect(await cells(page)).toEqual([]);
    expect(await mainTitles(page)).toEqual(DEFAULT_TITLES);
    await page.context().close();

    await stack.install([{ tenantId: 'tenant-a', feature: 'photo-review' }]);
    const photos = await open(USERS.acmeSupervisor.email);
    expect(await cells(photos.page)).toEqual(['block:jobPhotos', 'block:jobSummary']);
    await photos.page.context().close();
  });

  it('(f) sends no host data beyond the blocks, and hiding is presentation only', async () => {
    await stack.install([{ tenantId: 'tenant-a', feature: 'job-workbench' }]);
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    // What the region's feature panel gets is what the slot route serves any slot: the jobs.get
    // output (counts and flags), never the host's customer, address or people.
    const served = await slotRequest(
      cookie,
      { slot: REGION, slotContext: { jobId: JOB } },
      { base: stack.app },
    );
    const text = JSON.stringify(served.body);
    expect(text).toContain('"feature":"job-workbench"');
    for (const hostOnly of [
      JOBS.acmeCommercialHigh.customerName,
      JOBS.acmeCommercialHigh.siteAddress,
      USERS.acmeTech1.email,
    ]) {
      expect(text).not.toContain(hostOnly);
    }
    // The hidden details card is not drawn, but the page still carries the default (the
    // fallback if the replacement fails in the browser): hiding a block is presentation, never
    // withholding. The same user sees the same data on the default page (ADR-0031, open risk).
    const page = await fetch(`${stack.app}/jobs/${JOB}`, { headers: { cookie } });
    expect(await page.text()).toContain('Scheduled for');
  });
});

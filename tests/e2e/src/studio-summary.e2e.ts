// E5-3 (ADR-0036): a tenant admin asks Studio for "a summary of open jobs by status and total
// quoted value" on their own Job quotes feature, previews it with the organization's records and
// with simulated ones, renames and reorders its tiles in edit mode, and publishes it under the
// Recommended policy with no provider review (a summary over records the feature already lists is
// presentation). On the published page the numbers are the organization's, counted under the
// list's access filter: a quote on a job the admin can no longer see stops counting, and anyone
// the app does not let open the page (a technician, another organization) gets the app's uniform
// 404 and no number.
//
// Everything is real: management, the build worker, the runtime in managed mode, the built
// reference app with its Studio relay on the scripted adapter, Postgres, S3 and Chromium, on the
// E3-c stack with its own control database. Set E2E_SCREENS to a directory with `before/` and
// `after/` to keep screenshots.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

import { chromium, type Browser, type Locator, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getPool } from '../../../apps/reference-field-service/src/server/db/client.ts';
import { call, cloneJob, JOBS, sessionCookie, TENANTS, USERS } from './harness.ts';
import { browserHeaders, pageRequest } from './issue-resolution.ts';
import { REPO } from './managed/stack.ts';
import { signIn } from './pages.ts';
import { setPreset, startBlankStack } from './studio-blank/stack.ts';
import {
  liveInEditor,
  publishFromEditor,
  startSomethingNew,
  type Started,
} from './studio-blank/steps.ts';
import {
  generation,
  isObject,
  nextGeneration,
  prop,
  stack,
  stopStack,
} from './studio-draft-publish/stack.ts';
import { ASK, summarySteps, type QuoteStatus } from './studio-summary/script.ts';
import { editor, LONG, openStudio, send } from './studio-ui.ts';

const SUITE = { name: 'studio-summary', database: 'eachform_control_e2e_studio_summary' };
const SCREENS = process.env['E2E_SCREENS'];
const CONVERSATIONS_KEY = 'eachform.studio.conversations';
/** A job of the organization that later moves to another one (the admin can no longer see it). */
const MOVED_JOB = 'job_acme_e53_moved';

/** The quotes recorded on the organization's jobs: two open, 9,250.00 USD in all. */
const QUOTES: readonly (readonly [string, string, QuoteStatus, number])[] = [
  [JOBS.acmeCommercialHigh.id, 'Panel upgrade', 'open', 420_000],
  [JOBS.acmeCommercialHigh.id, 'Inverter swap', 'accepted', 180_000],
  [JOBS.acmeCommercialAtThreshold.id, 'Battery add-on', 'open', 250_000],
  [JOBS.acmeCommercialLow.id, 'Roof survey', 'sent', 45_000],
  [JOBS.acmeStandardUnassigned.id, 'Cable run', 'declined', 30_000],
];
/** One more open quote, on the job that moves away: counted only while the admin can see it. */
const MOVED_QUOTE = [MOVED_JOB, 'Carport array', 'open', 777_700] as const;

let browser: Browser;
let admin: Page;
let quotes: Started;

async function shot(page: Page, name: string): Promise<void> {
  if (SCREENS !== undefined) await page.screenshot({ path: `${SCREENS}/${name}.png` });
}

function preview(page: Page): Locator {
  return editor(page).getByTestId('authoring-preview');
}

function sheet(page: Page): Locator {
  return preview(page).getByTestId('preview-page');
}

/** The value a summary tile labelled `label` shows (with its exact text for screen readers). */
function tile(scope: Locator, label: string): Locator {
  return scope
    .locator('dt')
    .filter({ hasText: new RegExp(`^${label}$`) })
    .locator('xpath=following-sibling::dd[1]');
}

/** Every summary value in `scope` fits its tile and the strip: none is cut off. */
async function expectNoClipping(scope: Locator): Promise<void> {
  const clipped: string[] = [];
  for (const strip of await scope.locator('dl').all()) {
    // oxlint-disable-next-line no-await-in-loop -- one strip
    const edge = await strip.boundingBox();
    // oxlint-disable-next-line no-await-in-loop -- one strip
    for (const value of await strip.locator('dd').all()) {
      // oxlint-disable-next-line no-await-in-loop -- a few tiles
      const [box, cell, widths] = await Promise.all([
        value.boundingBox(),
        value.locator('xpath=..').boundingBox(),
        value.evaluate((el) => [
          Number(Reflect.get(el, 'scrollWidth')),
          Number(Reflect.get(el, 'clientWidth')),
        ]),
      ]);
      const cut =
        edge === null ||
        box === null ||
        cell === null ||
        (widths[0] ?? 0) > (widths[1] ?? 0) + 1 ||
        box.x + box.width > cell.x + cell.width + 0.5 ||
        cell.x + cell.width > edge.x + edge.width + 0.5;
      // oxlint-disable-next-line no-await-in-loop -- a few tiles
      if (cut) clipped.push((await value.textContent()) ?? '');
    }
  }
  expect(clipped).toEqual([]);
}

/** Records a quote on `jobId` through the published feature's form, as the admin. */
async function addQuote(
  cookie: string,
  [jobId, title, status, amountCents]: readonly [string, string, QuoteStatus, number],
): Promise<void> {
  const base = stack().appUrl;
  const added = await call('POST', '/api/eachform/page-submit', {
    base,
    body: {
      surface: 'custom.page',
      feature: quotes.feature,
      pageId: 'job-quotes',
      slug: 'job-quotes',
      pageContext: { jobId },
      formId: 'add',
      idempotencyKey: randomBytes(16).toString('hex'),
      values: { title, status, amountCents },
    },
    headers: browserHeaders(base, cookie),
  });
  if (added.status !== 200) throw new Error(`adding a quote answered ${added.text}`);
}

/** The summary's measures as the Quotes page reads them for `email`. */
async function measuresFor(email: string): Promise<Record<string, unknown>> {
  const read = await pageRequest(stack().appUrl, await sessionCookie(email), 'quotes', {});
  expect(read.status).toBe(200);
  const glance = prop(read.body, 'page', 'panel', 'data', 'glance');
  const measures = prop(glance, 'measures');
  return { truncated: prop(glance, 'truncated'), ...(isObject(measures) ? measures : {}) };
}

beforeAll(async () => {
  browser = await chromium.launch();
  await startBlankStack(browser, SUITE);
  // This suite's steps first; the app reads its script when it first serves Studio.
  const path = `${REPO}target/e2e-managed-${SUITE.name}/authoring.script.json`;
  const written: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const steps = prop(written, 'steps');
  writeFileSync(
    path,
    JSON.stringify({
      script: 1,
      steps: [...summarySteps(), ...(Array.isArray(steps) ? steps : [])],
    }),
  );
  ({ page: admin } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl));
  await admin.setViewportSize({ width: 1280, height: 900 });
  await openStudio(admin);
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
});

describe('E5-3: a summary of the organization’s own records', () => {
  it('publishes Job quotes and records quotes on the organization’s jobs', async () => {
    await setPreset('recommended');
    quotes = await startSomethingNew(admin, ASK.quotes, 'Job quotes');
    const before = await generation();
    await publishFromEditor(admin, '1.0.0', 'permit');
    await liveInEditor(admin);
    await nextGeneration(before);

    await cloneJob(JOBS.acmeStandardHigh.id, MOVED_JOB, 12_000);
    const cookie = await sessionCookie(USERS.acmeAdmin.email);
    for (const quote of [...QUOTES, MOVED_QUOTE]) {
      // oxlint-disable-next-line no-await-in-loop -- six quotes, in order
      await addQuote(cookie, quote);
    }
    const listed = await pageRequest(stack().appUrl, cookie, 'job-quotes', {
      jobId: JOBS.acmeCommercialHigh.id,
    });
    expect(JSON.stringify(prop(listed.body, 'page', 'panel', 'data'))).toContain('Inverter swap');
    await admin.goto('/custom/quotes');
    await admin.getByRole('main').getByRole('heading', { name: 'Quotes', level: 1 }).waitFor();
    await shot(admin, 'before/app-quotes-page');
  });

  it('asks Studio for the summary and previews it with the organization’s quotes', async () => {
    await admin.evaluate((key) => localStorage.removeItem(key), CONVERSATIONS_KEY);
    await openStudio(admin);
    await admin.getByRole('button', { name: 'Change Job quotes', exact: true }).click();
    await editor(admin).getByLabel('Describe a change').waitFor(LONG);
    await shot(admin, 'before/studio-editor');
    await send(admin, ASK.summary, 'draft');

    await preview(admin)
      .getByRole('navigation', { name: 'Preview pages' })
      .getByRole('button', { name: 'Quotes', exact: true })
      .click(LONG);
    const live = sheet(admin);
    await tile(live, 'Open quotes').waitFor(LONG);
    expect(await tile(live, 'Open quotes').textContent()).toBe('3');
    expect(await tile(live, 'All quotes').textContent()).toBe('6');
    expect(await tile(live, 'Accepted value').textContent()).toBe('$1,800.00');
    expect(await tile(live, 'Total quoted').textContent()).toBe('$17,027.00');
    await expectNoClipping(live);
    await shot(admin, 'after/preview-live');

    // Simulated people on sample data: numbers from the sample records, nothing asked of the app.
    await preview(admin).getByRole('radio').nth(1).check();
    await preview(admin)
      .getByTestId('preview-data')
      .getByText('Simulated data for this role', { exact: true })
      .waitFor();
    await tile(sheet(admin), 'Open quotes').waitFor();
    await shot(admin, 'after/preview-synthetic');
    await preview(admin).getByRole('radio').nth(0).check();

    // The same draft in the Customize drawer, beside the app's own page: a narrower preview.
    await admin.goto('/custom/quotes');
    await admin.getByRole('button', { name: 'Customize' }).click();
    const drawer = admin.getByRole('dialog', { name: 'Customize FieldOps' });
    await drawer.getByRole('button', { name: /^(Change|Continue changing) Job quotes$/ }).click();
    // A narrow drawer puts the preview behind a tab; wait for either before choosing.
    const tab = drawer.getByRole('tab', { name: 'Preview' });
    await tab.or(drawer.getByTestId('authoring-preview')).first().waitFor(LONG);
    if ((await tab.count()) > 0) await tab.click();
    // The app's page behind the drawer shows the draft in place too.
    await admin
      .getByRole('main')
      .getByRole('region', { name: /^Previewing draft/ })
      .waitFor(LONG);
    await drawer
      .getByRole('navigation', { name: 'Preview pages' })
      .getByRole('button', { name: 'Quotes', exact: true })
      .click(LONG);
    const narrow = drawer.getByTestId('preview-page');
    await tile(narrow, 'Open quotes').waitFor(LONG);
    expect(await tile(narrow, 'Accepted value').textContent()).toBe('$1,800.00');
    await expectNoClipping(narrow);
    await shot(admin, 'after/preview-drawer');
    await drawer.getByRole('button', { name: 'Close' }).first().click();
    await drawer.waitFor({ state: 'hidden' });
    await openStudio(admin);
    await admin.getByRole('button', { name: /^(Change|Continue changing) Job quotes$/ }).click();
    await editor(admin).getByLabel('Describe a change').waitFor(LONG);
  });

  it('renames and reorders the summary’s tiles in edit mode', async () => {
    await editor(admin).getByTestId('authoring-edit').click(LONG);
    const summary = editor(admin)
      .getByTestId('edit-panel')
      .getByRole('region', { name: 'Summary: Open work' });
    await summary.getByRole('button', { name: 'Rename tile “All quotes”' }).click();
    const box = summary.getByLabel('New name for tile “All quotes”');
    await box.fill('Quotes given');
    await box.press('Enter');
    await summary.getByRole('button', { name: 'Rename tile “Quotes given”' }).waitFor(LONG);

    // Total quoted first: pick it up, move it up one, drop it.
    const handle = summary.getByRole('button', { name: 'Move Total quoted, position 2 of 4' });
    await handle.focus();
    await admin.keyboard.press('Space');
    await admin.keyboard.press('ArrowUp');
    await admin.keyboard.press('Space');
    await summary
      .getByRole('button', { name: 'Move Total quoted, position 1 of 4' })
      .and(admin.locator(':not([aria-disabled="true"])'))
      .waitFor(LONG);
    expect(
      await summary.getByRole('list', { name: 'Tiles' }).getByTestId('edit-summary-item').count(),
    ).toBe(4);
    await shot(admin, 'after/studio-edit-summary');
    await editor(admin).getByTestId('authoring-edit').click();
  });

  it('publishes the summary under Recommended, with no review', async () => {
    const before = await generation();
    await publishFromEditor(admin, '1.1.0', 'permit');
    await liveInEditor(admin);
    await nextGeneration(before);
    expect(await generation()).toBeGreaterThan(before);
  });

  it('shows the admin the organization’s numbers on the Quotes page', async () => {
    expect(await measuresFor(USERS.acmeAdmin.email)).toMatchObject({
      truncated: false,
      open: { value: 3 },
      quoted: { value: 1_702_700 },
      won: { value: 180_000 },
      all: { value: 6 },
      bystatus: {
        value: 6,
        groups: [
          { key: 'open', value: 3 },
          { key: 'accepted', value: 1 },
          { key: 'declined', value: 1 },
          { key: 'sent', value: 1 },
        ],
      },
    });
    await admin.goto('/custom/quotes');
    const main = admin.getByRole('main');
    await tile(main, 'Quotes given').waitFor(LONG);
    // Edit mode's order: Total quoted first.
    expect(await main.locator('dt').first().textContent()).toBe('Total quoted');
    expect(await tile(main, 'Open quotes').textContent()).toBe('3');
    expect(await tile(main, 'Quotes given').textContent()).toBe('6');
    expect(await tile(main, 'Total quoted').textContent()).toBe('$17,027.00');
    await main.getByRole('list', { name: 'Quotes by status' }).waitFor();
    await expectNoClipping(main);
    await shot(admin, 'after/app-summary-desktop');
    await admin.setViewportSize({ width: 390, height: 844 });
    await expectNoClipping(main);
    await shot(admin, 'after/app-summary-390');
    await admin.setViewportSize({ width: 1280, height: 900 });
  });

  it('stops counting a quote once its job is one the admin cannot see', async () => {
    await getPool().query('UPDATE jobs SET tenant_id = $1 WHERE id = $2', [
      TENANTS.birch.id,
      MOVED_JOB,
    ]);
    expect(await measuresFor(USERS.acmeAdmin.email)).toMatchObject({
      truncated: false,
      open: { value: 2 },
      quoted: { value: 925_000 },
      all: { value: 5 },
      bystatus: {
        value: 5,
        groups: [
          { key: 'open', value: 2 },
          { key: 'accepted', value: 1 },
          { key: 'declined', value: 1 },
          { key: 'sent', value: 1 },
        ],
      },
    });
    await admin.reload();
    const main = admin.getByRole('main');
    await tile(main, 'Open quotes').getByText('2', { exact: true }).waitFor(LONG);
    expect(await tile(main, 'Total quoted').textContent()).toBe('$9,250.00');
    expect(await tile(main, 'Quotes given').textContent()).toBe('5');
    await shot(admin, 'after/app-summary-hidden-excluded');
  });

  it('gives a technician and another organization the uniform 404 and no number', async () => {
    const unknown = await pageRequest(
      stack().appUrl,
      await sessionCookie(USERS.acmeSupervisor.email),
      'no-such-page',
      {},
    );
    for (const email of [USERS.acmeTech1.email, USERS.birchSupervisor.email]) {
      // oxlint-disable-next-line no-await-in-loop -- two people
      const read = await pageRequest(stack().appUrl, await sessionCookie(email), 'quotes', {});
      expect({ email, status: read.status, body: read.body }).toEqual({
        email,
        status: unknown.status,
        body: unknown.body,
      });
      expect(read.text).not.toContain('measures');
      // oxlint-disable-next-line no-await-in-loop -- two people
      const { page } = await signIn(browser, email, stack().appUrl);
      // oxlint-disable-next-line no-await-in-loop -- two people
      expect((await page.goto('/custom/quotes'))?.status()).toBe(404);
      // oxlint-disable-next-line no-await-in-loop -- two people
      await page.context().close();
    }
  });
});

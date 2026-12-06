// ADR-0039: the M5 owner's equipment checkouts, built from Studio, with child pages that live
// under their parent. "Check out equipment" opens at /custom/equipment/equipment-checkout with
// breadcrumbs back to Equipment (the old flat URL redirects there; any other path is the app's
// 404); saving it returns to Equipment, which says what was checked out and shows the new
// checkout without a reload; the jobs list offers "Check out equipment" only on jobs FieldOps
// still lets records be added to (its writable anchor), and a forged checkout on a completed
// job is still refused by FieldOps. Another organization sees none of it.
//
// Everything is real: management, the build worker, the runtime in managed mode, the built
// reference app with its Studio relay on the scripted adapter, Postgres, S3 and Chromium, on the
// E3-c stack with its own control database. Set E2E_SCREENS to a directory with `before/` and
// `after/` to keep screenshots.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

import { chromium, type Browser, type Locator, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { call, JOBS, sessionCookie, USERS } from './harness.ts';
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
  nextGeneration,
  prop,
  stack,
  stopStack,
} from './studio-draft-publish/stack.ts';
import { ASK, nestedSteps, SUITE } from './studio-nested-pages/script.ts';
import { editor, LONG, openStudio } from './studio-ui.ts';

const SCREENS = process.env['E2E_SCREENS'];
const OPEN_JOB = JOBS.acmeCommercialHigh; // in progress
const DONE_JOB = JOBS.acmeCompleted; // completed
const NESTED = '/custom/equipment/equipment-checkout';

let browser: Browser;
let admin: Page;
let feature: Started;

async function shot(page: Page, name: string): Promise<void> {
  if (SCREENS !== undefined)
    await page.screenshot({ path: `${SCREENS}/${name}.png`, fullPage: true });
}

/** A desktop screenshot, then the same page at a phone's width. */
async function shots(page: Page, name: string): Promise<void> {
  await shot(page, name);
  await page.setViewportSize({ width: 390, height: 844 });
  // The page stays within the phone's width (no sideways scrolling).
  expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(390);
  await shot(page, `${name}-390`);
  await page.setViewportSize({ width: 1280, height: 900 });
}

/** Where the "Status" label of the jobs list's row `title` starts, in pixels from the left. */
async function statusLeft(page: Page, title: string): Promise<number | undefined> {
  return (await jobRow(page, title).getByText('Status', { exact: true }).boundingBox())?.x;
}

/** The row of the jobs list that shows `title`. */
function jobRow(page: Page, title: string): Locator {
  return page.getByRole('main').getByRole('listitem').filter({ hasText: title });
}

/** The checkouts Equipment's board shows `email`, by equipment name. */
async function checkouts(email: string): Promise<string[]> {
  const read = await pageRequest(stack().appUrl, await sessionCookie(email), 'equipment', {});
  expect(read.status).toBe(200);
  const items = prop(read.body, 'page', 'panel', 'data', 'loans', 'items');
  if (!Array.isArray(items)) throw new Error(`no checkouts: ${read.text}`);
  return items.map((item: unknown) => String(prop(item, 'body', 'equipment')));
}

beforeAll(async () => {
  browser = await chromium.launch();
  await startBlankStack(browser, SUITE);
  // This suite's step first; the app reads its script when it first serves Studio.
  const path = `${REPO}target/e2e-managed-${SUITE.name}/authoring.script.json`;
  const written: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const steps = prop(written, 'steps');
  writeFileSync(
    path,
    JSON.stringify({
      script: 1,
      steps: [...nestedSteps(), ...(Array.isArray(steps) ? steps : [])],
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

describe('ADR-0039: child pages, return after save and writable anchors', () => {
  it('builds Equipment in Studio, whose preview nests the checkout page under it', async () => {
    await setPreset('recommended');
    feature = await startSomethingNew(admin, ASK, 'Equipment checkouts');
    const preview = editor(admin).getByTestId('authoring-preview');
    await preview
      .getByRole('navigation', { name: 'Preview pages' })
      .getByRole('button', { name: 'Check out equipment', exact: true })
      .click(LONG);
    const sheet = preview.getByTestId('preview-page');
    const crumbs = sheet.getByRole('navigation', { name: 'Breadcrumb' });
    await crumbs.getByRole('button', { name: 'Equipment' }).waitFor(LONG);
    expect(await crumbs.getByText('Check out equipment').getAttribute('aria-current')).toBe('page');
    await shot(admin, 'after/studio-preview-breadcrumbs');

    const before = await generation();
    await publishFromEditor(admin, '1.0.0', 'permit');
    await liveInEditor(admin);
    await nextGeneration(before);
    expect(feature.feature).not.toBe('');
  });

  it('offers checkouts only on jobs FieldOps still takes records about', async () => {
    await admin.goto('/custom/equipment');
    const main = admin.getByRole('main');
    await main.getByRole('heading', { name: 'Equipment', level: 1 }).waitFor(LONG);
    // A top page has no breadcrumbs.
    expect(await main.getByRole('navigation', { name: 'Breadcrumb' }).count()).toBe(0);
    const open = jobRow(admin, OPEN_JOB.title).getByRole('link', { name: 'Check out equipment' });
    expect(await open.getAttribute('href')).toBe(`${NESTED}?jobId=${OPEN_JOB.id}`);
    await jobRow(admin, DONE_JOB.title).waitFor();
    expect(
      await jobRow(admin, DONE_JOB.title)
        .getByRole('link', { name: 'Check out equipment' })
        .count(),
    ).toBe(0);
    // FieldOps's job status reads in its own words, as the job page's badge does.
    expect(
      await jobRow(admin, OPEN_JOB.title).getByText('In progress', { exact: true }).count(),
    ).toBe(1);
    expect(
      await jobRow(admin, DONE_JOB.title).getByText('Completed', { exact: true }).count(),
    ).toBe(1);
    expect(await main.getByText(/\b(in_progress|completed|scheduled)\b/).count()).toBe(0);
    // The fields keep their columns whether or not the row offers the link.
    expect(await statusLeft(admin, DONE_JOB.title)).toBe(await statusLeft(admin, OPEN_JOB.title));
    await shots(admin, 'after/app-equipment');
  });

  it('opens the checkout page at its nested URL, with breadcrumbs back to Equipment', async () => {
    await jobRow(admin, OPEN_JOB.title).getByRole('link', { name: 'Check out equipment' }).click();
    await admin.waitForURL(`**${NESTED}?jobId=${OPEN_JOB.id}`);
    const main = admin.getByRole('main');
    await main.getByRole('heading', { name: 'Check out equipment', level: 1 }).waitFor(LONG);
    const crumbs = main.getByRole('navigation', { name: 'Breadcrumb' });
    expect(await crumbs.getByRole('link', { name: 'Equipment' }).getAttribute('href')).toBe(
      '/custom/equipment',
    );
    expect(await crumbs.getByText('Check out equipment').getAttribute('aria-current')).toBe('page');
    // No "Back to Equipment" link any more: the breadcrumbs are the way back.
    expect(await main.getByRole('link', { name: 'Back to Equipment' }).count()).toBe(0);
    // The form is the card's only content: no divider above its first field.
    expect(
      await admin.evaluate("getComputedStyle(document.querySelector('main form')).borderTopWidth"),
    ).toBe('0px');
    await shots(admin, 'after/app-checkout-nested');
  });

  it('redirects the old flat URL, and answers any other path with the app’s 404', async () => {
    await admin.goto(`/custom/equipment-checkout?jobId=${OPEN_JOB.id}`);
    await admin.waitForURL(`**${NESTED}?jobId=${OPEN_JOB.id}`);
    for (const path of [
      '/custom/checkout-status/equipment-checkout',
      '/custom/equipment/equipment-checkout/checkout-status',
      '/custom/equipment/equipment-checkout/extra/more',
      '/custom/equipment%2Fequipment-checkout',
      '/custom/equipment/..%2Fequipment-checkout',
      '/custom/Equipment/equipment-checkout',
      '/custom/nowhere',
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one path at a time
      const response = await admin.goto(path);
      expect({ path, status: response?.status() }).toEqual({ path, status: 404 });
    }
  });

  it('returns to Equipment after a save, says what was checked out and shows it', async () => {
    await admin.goto(`${NESTED}?jobId=${OPEN_JOB.id}`);
    const main = admin.getByRole('main');
    await main.getByLabel('Equipment name or asset tag').fill('Torque wrench');
    await main.getByLabel('Checked out to').fill('Sam Ortiz');
    // The page must not reload: the router changes it.
    await admin.evaluate('window.eachformNoReload = true');
    await main.getByRole('button', { name: 'Check out equipment' }).click();
    await admin.waitForURL('**/custom/equipment');
    const notice = main.locator('output.eachform-page-notice');
    await notice.getByText('Checked out Torque wrench').waitFor(LONG);
    expect(await notice.getAttribute('aria-live')).toBe('polite');
    await main.getByText('Torque wrench', { exact: true }).first().waitFor(LONG);
    expect(await admin.evaluate('window.eachformNoReload')).toBe(true);
    // No due date: the card shows a dash, and says "Not set" to screen readers.
    const due = main.locator('.eachform-board__field', { hasText: 'Due back' });
    expect(await due.locator('dd').textContent()).toBe('—Not set');
    expect(
      await admin.evaluate(
        "getComputedStyle(document.querySelector('.eachform-board__unset')).borderTopWidth",
      ),
    ).toBe('0px');
    await shots(admin, 'after/app-returned-with-notice');
    expect(await checkouts(USERS.acmeAdmin.email)).toContain('Torque wrench');
    // Said once: dismissed, and gone on the next visit.
    await notice.getByRole('button', { name: 'Dismiss' }).click();
    await admin.reload();
    await main.getByRole('heading', { name: 'Equipment', level: 1 }).waitFor(LONG);
    expect(await main.getByText('Checked out Torque wrench').count()).toBe(0);
  });

  it('still refuses a forged checkout on a completed job', async () => {
    const base = stack().appUrl;
    const forged = await call('POST', '/api/eachform/page-submit', {
      base,
      body: {
        surface: 'custom.page',
        feature: feature.feature,
        pageId: 'equipment-checkout',
        slug: 'equipment-checkout',
        pageContext: { jobId: DONE_JOB.id },
        formId: 'view',
        idempotencyKey: randomBytes(16).toString('hex'),
        values: { equipment: 'Ladder', borrower: 'Sam Ortiz' },
      },
      headers: browserHeaders(base, await sessionCookie(USERS.acmeAdmin.email)),
    });
    expect(forged.status).toBeGreaterThanOrEqual(400);
    expect(await checkouts(USERS.acmeAdmin.email)).not.toContain('Ladder');
  });

  it('leaves another organization alone', async () => {
    const { page: birch } = await signIn(browser, USERS.birchAdmin.email, stack().appUrl);
    for (const path of ['/custom/equipment', NESTED, '/custom/equipment-checkout']) {
      // oxlint-disable-next-line no-await-in-loop -- one path at a time
      const response = await birch.goto(path);
      expect({ path, status: response?.status() }).toEqual({ path, status: 404 });
    }
    await birch.context().close();
  });
});

// ADR-0043: what the turn-off suite's admin, supervisor and provider do, as reusable steps: the
// region editor's layout saved into a customization, the provider's approval of a reviewed
// layout, a loan recorded in Loaner tools, the Console signed in as the owner, and turning a
// customization off or on again from a Studio row.
import { randomBytes } from 'node:crypto';

import type { Browser, Locator, Page } from 'playwright';

import { call, sessionCookie } from '../harness.ts';
import { browserHeaders } from '../issue-resolution.ts';
import { APP, ENVIRONMENT, MANAGEMENT_PASSWORD, MANAGEMENT_USERS, ORG } from '../managed/stack.ts';
import { openJob } from '../pages.ts';
import { waitingReview } from '../reviews.ts';
import {
  APP_ENV,
  eachform,
  generation,
  nextGeneration,
  stack,
} from '../studio-draft-publish/stack.ts';
import { navOrder } from '../studio-navigation/steps.ts';
import { regionCells, reviewPage } from '../studio-regions/steps.ts';
import { LONG } from '../studio-ui.ts';

export const SUITE = { name: 'studio-turn-off', database: 'eachform_control_e2e_studio_turn_off' };
export const ENV_PATH = `/orgs/${ORG}/apps/${APP}/environments/${ENVIRONMENT}`;

/** Polls the provider's queue until the organization's publish waits for review. */
async function waitingPublish(page: Page): Promise<string> {
  const deadline = Date.now() + 60_000;
  let review = await waitingReview(eachform, APP_ENV, 'tenant-a', 'publish');
  while (review === undefined && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling until the request is recorded
    await page.waitForTimeout(500);
    // oxlint-disable-next-line no-await-in-loop -- polling until the request is recorded
    review = await waitingReview(eachform, APP_ENV, 'tenant-a', 'publish');
  }
  if (review === undefined) throw new Error('the layout does not wait for review');
  return String(review['id']);
}

/**
 * The provider approves the organization's waiting layout in the Console ("How the page changes")
 * and the runtime gets it.
 */
export async function approveLayout(
  browser: Browser,
  admin: Page,
  heading = 'How the page changes',
): Promise<void> {
  const id = await waitingPublish(admin);
  const owner = await reviewPage(browser, id);
  await owner.getByRole('heading', { name: heading }).waitFor();
  const before = await generation();
  await owner.getByRole('button', { name: 'Approve and publish' }).click();
  let waiting = true;
  const deadline = Date.now() + 60_000;
  while (waiting && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling until the approval is recorded
    await admin.waitForTimeout(500);
    // oxlint-disable-next-line no-await-in-loop -- polling until the approval is recorded
    const now = await waitingReview(eachform, APP_ENV, 'tenant-a', 'publish');
    waiting = now !== undefined && String(now['id']) === id;
  }
  await owner.context().close();
  if (waiting) throw new Error(`request ${id} was not approved`);
  await nextGeneration(before);
}

/** Records a loan on `jobId` through Loaner tools' form, as `email`. */
export async function lendTool(
  email: string,
  feature: string,
  jobId: string,
  tool: string,
): Promise<void> {
  const base = stack().appUrl;
  const lent = await call('POST', '/api/eachform/page-submit', {
    base,
    body: {
      surface: 'custom.page',
      feature,
      pageId: 'job-tool-loans',
      slug: 'job-tool-loans',
      pageContext: { jobId },
      formId: 'lend',
      idempotencyKey: randomBytes(16).toString('hex'),
      values: { tool, borrower: 'Sam Rivera', dueBack: '2026-12-20' },
    },
    headers: browserHeaders(base, await sessionCookie(email)),
  });
  if (lent.status !== 200) throw new Error(`lending a tool answered ${lent.text}`);
}

/** Reopens `jobId` until it shows a layout (any), and returns its region cells. */
export async function someLayout(page: Page, jobId: string): Promise<string[]> {
  const deadline = Date.now() + 60_000;
  let now: string[] = [];
  while (now.length === 0 && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- reopening until the layout is live
    await openJob(page, jobId);
    // oxlint-disable-next-line no-await-in-loop -- reopening until the layout is live
    now = await regionCells(page);
    // oxlint-disable-next-line no-await-in-loop -- polling
    if (now.length === 0) await page.waitForTimeout(1000);
  }
  return now;
}

/** Reloads until the header's menu starts with `lead`; returns the whole menu. */
export async function navLeads(page: Page, lead: readonly string[]): Promise<string[]> {
  const deadline = Date.now() + 60_000;
  let now = await navOrder(page);
  while (
    JSON.stringify(now.slice(0, lead.length)) !== JSON.stringify(lead) &&
    Date.now() < deadline
  ) {
    // oxlint-disable-next-line no-await-in-loop -- polling the rendered page
    await page.waitForTimeout(1000);
    // oxlint-disable-next-line no-await-in-loop -- polling the rendered page
    await page.reload();
    // oxlint-disable-next-line no-await-in-loop -- polling the rendered page
    now = await navOrder(page);
  }
  return now;
}

/** The Console signed in as the owner (close its context after). */
export async function consoleAsOwner(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ baseURL: stack().managementUrl });
  const owner = await context.newPage();
  await owner.goto('/login');
  await owner.getByLabel('Email').fill(MANAGEMENT_USERS.owner);
  await owner.getByLabel('Password').fill(MANAGEMENT_PASSWORD);
  await owner.getByRole('button', { name: 'Sign in' }).click();
  await owner.waitForURL('**/dashboard');
  return owner;
}

/** Opens the switch's dialog from `scope` (a row, or History) and returns it. */
export async function switchDialog(
  page: Page,
  scope: Locator,
  action: 'turn-off' | 'turn-on',
): Promise<Locator> {
  await scope.getByTestId(action).click();
  const dialog = page.getByTestId(`${action}-dialog`);
  await dialog.waitFor();
  return dialog;
}

/** Confirms the switch's dialog and waits until it closes (it stays open with a refusal). */
export async function confirmSwitch(
  dialog: Locator,
  action: 'turn-off' | 'turn-on',
): Promise<void> {
  await dialog.getByTestId(`${action}-confirm`).click();
  await dialog.waitFor({ state: 'hidden', ...LONG });
}

// Browser and provider steps of the M5′ rehearsal (`m5-rehearsal.e2e.ts`): what the owner does in
// Studio and the Console, and what a FieldOps operator does for the reshape, as reusable steps.
import type { Browser, Page } from 'playwright';

import { MANAGEMENT_USERS } from '../managed/stack.ts';
import { openJob } from '../pages.ts';
import { editor, goHome, LONG } from '../studio-ui.ts';
import type { Cli } from './stack.ts';
import { APP_ENV, consolePage, ENV_PATH, isObject, prop } from './stack.ts';

/** Opens the conversation on one of the organization's features from Home. */
export async function changeFeature(page: Page, name: string): Promise<void> {
  await goHome(page);
  await page
    .getByRole('button', { name: new RegExp(`^(Change|Continue changing) ${name}$`) })
    .click();
  await editor(page).getByRole('heading', { name, exact: true }).first().waitFor(LONG);
  // Home reopens the conversation a version was published from; it is closed, and the Editor
  // offers a new one from the published version (one more click; see the report's rough edges).
  const composer = page.getByTestId('authoring-panel').getByLabel('Describe a change');
  await composer.waitFor(LONG);
  if (await composer.isDisabled()) {
    await page.getByRole('button', { name: 'Start a new conversation' }).first().click();
    const deadline = Date.now() + LONG.timeout;
    // oxlint-disable-next-line no-await-in-loop -- polling until the new conversation opens
    while ((await composer.isDisabled()) && Date.now() < deadline) await page.waitForTimeout(250);
    if (await composer.isDisabled()) throw new Error(`no new conversation on ${name}`);
  }
}

/** The id of the request from tenant A waiting for review, per the provider's queue. */
export async function waitingRequest(cli: Cli, kind: 'publish' | 'rollback'): Promise<string> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling until the request is recorded
    const reviews = prop(await cli('publisher', 'reviews', 'list', ...APP_ENV), 'reviews');
    const found = Array.isArray(reviews)
      ? reviews.find((r) => prop(r, 'tenant') === 'tenant-a' && prop(r, 'kind') === kind)
      : undefined;
    if (isObject(found)) return String(found['id']);
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`no ${kind} request from tenant-a waits for review`);
}

/** The Console's review page for `request`, signed in as the owner (close its context after). */
export async function reviewPage(
  browser: Browser,
  managementUrl: string,
  request: string,
): Promise<Page> {
  const owner = await consolePage(browser, managementUrl);
  await owner.goto(`${ENV_PATH}/reviews/${request}`);
  await owner.getByRole('button', { name: /^Approve and (publish|restore)$/ }).waitFor();
  return owner;
}

/** Approves `request` in the Console, as the provider's owner would, until it leaves the queue. */
export async function approveInConsole(
  browser: Browser,
  managementUrl: string,
  cli: Cli,
  request: string,
): Promise<void> {
  const owner = await reviewPage(browser, managementUrl, request);
  await owner.getByRole('button', { name: /^Approve and (publish|restore)$/ }).click();
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling until the approval is recorded
    const reviews = prop(await cli('publisher', 'reviews', 'list', ...APP_ENV), 'reviews');
    if (Array.isArray(reviews) && !reviews.some((r) => prop(r, 'id') === request)) break;
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await owner.context().close();
  if (Date.now() >= deadline) {
    throw new Error(`request ${request} still waits for review after approving it in the Console`);
  }
}

/** The job page's region cells in layout order (`block:<name>`, `panel:<id>`); none: default. */
export async function regionCells(page: Page): Promise<string[]> {
  const nodes = await page.locator('[data-region-cell]').all();
  return Promise.all(
    nodes.map(async (node) => (await node.getAttribute('data-region-cell')) ?? ''),
  );
}

/**
 * The job page's region cells once they equal `expected`, reopening the job until the runtime runs
 * the installation change (a generation that only acknowledges an earlier change is not enough).
 */
export async function regionCellsBecome(
  page: Page,
  jobId: string,
  expected: readonly string[],
): Promise<string[]> {
  const deadline = Date.now() + 60_000;
  let cells: string[] = [];
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- reopening until the change is live
    await openJob(page, jobId);
    // oxlint-disable-next-line no-await-in-loop -- reopening until the change is live
    cells = await regionCells(page);
    if (JSON.stringify(cells) === JSON.stringify(expected)) break;
    // oxlint-disable-next-line no-await-in-loop -- polling
    await page.waitForTimeout(1000);
  }
  return cells;
}

/** The Console owner's email, for the report's expectations. */
export const CONSOLE_OWNER = MANAGEMENT_USERS.owner;

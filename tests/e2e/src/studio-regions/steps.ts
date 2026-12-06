// E6-p (ADR-0031): what the regions suite's admin does and checks, as reusable steps: the scripted
// chat answer that rearranges the job page in words, the job page's region cells, a request to
// the Equipment management form, the Studio publish dialog and the Console review.
import { randomBytes } from 'node:crypto';

import type { Browser, Locator, Page } from 'playwright';

import { call, sessionCookie } from '../harness.ts';
import { browserHeaders } from '../issue-resolution.ts';
import { ENVIRONMENT, APP, MANAGEMENT_PASSWORD, MANAGEMENT_USERS, ORG } from '../managed/stack.ts';
import { openJob } from '../pages.ts';
import { stack } from '../studio-draft-publish/stack.ts';
import { editor, LONG } from '../studio-ui.ts';

export const REGION = 'job.details.main';
export const SUITE = { name: 'studio-regions', database: 'eachform_control_e2e_studio_regions' };
const ENV_PATH = `/orgs/${ORG}/apps/${APP}/environments/${ENVIRONMENT}`;

/** What the admin says in the chat: the scripted step answers it with a layout. */
export const ASK_PHOTOS_FIRST =
  'Put the photos first on the job page, with the checklist and my equipment side by side under them.';

/** Equipment management's list of a job's equipment, as the region editor offers it. */
const EQUIPMENT_VIEW = {
  id: 'equipment',
  title: 'Equipment on this job',
  kind: 'list',
  collection: 'equipment',
  where: { jobId: { context: 'jobId' } },
  fields: [
    { label: 'Name', value: { field: 'name' } },
    { label: 'Serial', value: { field: 'serial' } },
    { label: 'Status', value: { field: 'status' }, display: 'badge' },
  ],
};

/** The scripted answer to {@link ASK_PHOTOS_FIRST}: one plan patch, the region's layout. */
export function regionSteps(): readonly unknown[] {
  return [
    {
      when: { includes: ['photos first on the job page'] },
      reply: {
        kind: 'plan',
        message: 'Rearranged the job page: photos first, the checklist and equipment under them.',
        patch: [
          {
            op: 'add',
            path: '/regions',
            value: {
              [REGION]: {
                layout: [
                  { cells: [{ block: 'jobPhotos' }] },
                  { cells: [{ block: 'jobChecklist' }, { view: 'equipment' }] },
                ],
                views: [EQUIPMENT_VIEW],
              },
            },
          },
        ],
      },
    },
  ];
}

/** The job page's region cells in layout order (`block:<name>`, `content`); none: the default. */
export async function regionCells(page: Page): Promise<string[]> {
  const nodes = await page.locator('main [data-region-cell]').all();
  return Promise.all(
    nodes.map(async (node) => (await node.getAttribute('data-region-cell')) ?? ''),
  );
}

/** Waits until the page's region cells are `expected` (in place: no reload). */
export async function cellsAre(page: Page, expected: readonly string[]): Promise<string[]> {
  const deadline = Date.now() + 30_000;
  let now = await regionCells(page);
  while (JSON.stringify(now) !== JSON.stringify(expected) && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling the rendered page
    await page.waitForTimeout(250);
    // oxlint-disable-next-line no-await-in-loop -- polling the rendered page
    now = await regionCells(page);
  }
  return now;
}

/** Reopens `jobId` until its cells are `expected` (an installation change takes a sync). */
export async function cellsBecome(
  page: Page,
  jobId: string,
  expected: readonly string[],
): Promise<string[]> {
  const deadline = Date.now() + 60_000;
  let now: string[] = [];
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- reopening until the change is live
    await openJob(page, jobId);
    // oxlint-disable-next-line no-await-in-loop -- reopening until the change is live
    now = await regionCells(page);
    if (JSON.stringify(now) === JSON.stringify(expected)) break;
    // oxlint-disable-next-line no-await-in-loop -- polling
    await page.waitForTimeout(1000);
  }
  return now;
}

/** Adds a piece of equipment to `jobId` through Equipment management's form, as `email`. */
export async function addEquipment(email: string, jobId: string, name: string): Promise<void> {
  const base = stack().appUrl;
  const added = await call('POST', '/api/eachform/page-submit', {
    base,
    body: {
      surface: 'custom.page',
      feature: 'equipment-management',
      pageId: 'job-equipment',
      slug: 'job-equipment',
      pageContext: { jobId },
      formId: 'add',
      idempotencyKey: randomBytes(16).toString('hex'),
      values: { name, serial: 'TW-1001', status: 'ok' },
    },
    headers: browserHeaders(base, await sessionCookie(email)),
  });
  if (added.status !== 200) throw new Error(`adding equipment answered ${added.text}`);
}

/** The region editor in the Studio drawer. */
export function regionEditor(page: Page): Locator {
  return editor(page).getByTestId('region-editor');
}

/** The region editor's cards in layout order (`block:<name>`, `view:<id>`). */
export async function editorCards(page: Page): Promise<string[]> {
  const cards = await regionEditor(page).getByTestId('region-card').all();
  return Promise.all(cards.map(async (card) => (await card.getAttribute('data-card')) ?? ''));
}

/**
 * Opens the Editor's publish dialog (titled "Publish" while Studio checks the draft, "Publish to
 * your team?" once the checked version's review is in).
 */
export async function openPublish(page: Page): Promise<Locator> {
  await editor(page).getByRole('button', { name: 'Publish', exact: true }).click();
  const dialog = page.getByTestId('publish-dialog');
  await dialog.waitFor(LONG);
  return dialog;
}

/** The Console's review page for `request`, signed in as the owner (close its context after). */
export async function reviewPage(browser: Browser, request: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: stack().managementUrl });
  const owner = await context.newPage();
  await owner.goto('/login');
  await owner.getByLabel('Email').fill(MANAGEMENT_USERS.owner);
  await owner.getByLabel('Password').fill(MANAGEMENT_PASSWORD);
  await owner.getByRole('button', { name: 'Sign in' }).click();
  await owner.waitForURL('**/dashboard');
  await owner.goto(`${ENV_PATH}/reviews/${request}`);
  await owner.getByRole('button', { name: 'Approve and publish' }).waitFor();
  return owner;
}

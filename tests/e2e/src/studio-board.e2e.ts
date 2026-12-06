// E5-2 (ADR-0038): a tenant admin asks Studio for "a board of issues by status" on their own Site
// issues feature, previews it with the organization's issues (a move there is a dry run: "Would
// move … Only in this preview." and nothing changes), looks at it in edit mode, and publishes it
// under the Recommended policy with no provider review (its moves are the ones the feature's
// Start work and Mark done forms already make; the feature itself, whose forms also leave a note
// on the job through a host action, waited for the provider's approval). On the published page a supervisor drags a card
// and it stays moved, moves another with the keyboard alone, cannot drop a card where the board
// has no move (it stays, with the reason), and a move made on a stale board is refused by the
// server and does not stick: the card shows where it really is, with a plain message. The server
// re-checks every move: one the board does not declare, and any move by someone the app does
// not let open the page, change nothing.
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
import { approveWaiting } from './reviews.ts';
import { setPreset, startBlankStack } from './studio-blank/stack.ts';
import {
  liveInEditor,
  publishFromEditor,
  startSomethingNew,
  type Started,
} from './studio-blank/steps.ts';
import { ASK, boardSteps, type IssueStatus } from './studio-board/script.ts';
import {
  APP_ENV,
  eachform,
  generation,
  nextGeneration,
  prop,
  stack,
  stopStack,
} from './studio-draft-publish/stack.ts';
import { editor, LONG, openStudio, send } from './studio-ui.ts';

const SUITE = { name: 'studio-board', database: 'eachform_control_e2e_studio_board' };
const SCREENS = process.env['E2E_SCREENS'];
const CONVERSATIONS_KEY = 'eachform.studio.conversations';

/** The issues logged on the organization's jobs, all open at first. */
const ISSUES: readonly (readonly [string, string, 'low' | 'medium' | 'high'])[] = [
  [JOBS.acmeCommercialHigh.id, 'Loose handrail on the east stair', 'high'],
  [JOBS.acmeCommercialHigh.id, 'Cracked tile by the inverter', 'medium'],
  [JOBS.acmeCommercialAtThreshold.id, 'Missing conduit clamp', 'low'],
  [JOBS.acmeCommercialLow.id, 'Scuffed paint in the plant room', 'low'],
  [JOBS.acmeStandardUnassigned.id, 'Gate code not working', 'medium'],
  [JOBS.acmeCommercialAtThreshold.id, 'Roof hatch will not latch', 'high'],
];
const HANDRAIL = 'Loose handrail on the east stair';
const TILE = 'Cracked tile by the inverter';
const HATCH = 'Roof hatch will not latch';

interface Card {
  readonly id: string;
  readonly version: number;
  readonly title: string;
  readonly status: IssueStatus;
}

let browser: Browser;
let admin: Page;
let supervisor: Page;
let issues: Started;

async function shot(page: Page, name: string): Promise<void> {
  if (SCREENS !== undefined) await page.screenshot({ path: `${SCREENS}/${name}.png` });
}

function preview(page: Page): Locator {
  return editor(page).getByTestId('authoring-preview');
}

/** A board's lane, by its column label (its heading reads "Open, 6 cards" to a screen reader). */
function lane(scope: Locator, label: string): Locator {
  return scope.locator('[data-board-lane]').filter({
    has: scope.page().locator('.eachform-board__lane-title', { hasText: new RegExp(`^${label},`) }),
  });
}

/** The titles of the cards a lane shows, in order. */
async function titlesIn(scope: Locator, label: string): Promise<string[]> {
  return lane(scope, label).locator('.eachform-board__title').allTextContents();
}

/** The page has no sideways scroll, and no card title or lane heading is cut off. */
async function expectNoOverflow(page: Page, scope: Locator): Promise<void> {
  const sideways: unknown = await page.evaluate(
    'document.documentElement.scrollWidth - window.innerWidth',
  );
  expect(Number(sideways)).toBeLessThanOrEqual(0);
  const cut = await scope
    .locator('.eachform-board__title, .eachform-board__lane-title, .eachform-board__field')
    .evaluateAll((elements) =>
      elements
        .filter(
          (el) =>
            Number(Reflect.get(el, 'scrollWidth')) > Number(Reflect.get(el, 'clientWidth')) + 1,
        )
        .map((el) => String(Reflect.get(el, 'textContent') ?? '')),
    );
  expect(cut).toEqual([]);
}

/** Logs an issue on `jobId` through the published feature's form, as the admin. */
async function logIssue(
  cookie: string,
  [jobId, title, severity]: readonly [string, string, string],
): Promise<void> {
  const base = stack().appUrl;
  const added = await call('POST', '/api/eachform/page-submit', {
    base,
    body: {
      surface: 'custom.page',
      feature: issues.feature,
      pageId: 'job-site-issues',
      slug: 'job-site-issues',
      pageContext: { jobId },
      formId: 'add',
      idempotencyKey: randomBytes(16).toString('hex'),
      values: { title, severity },
    },
    headers: browserHeaders(base, cookie),
  });
  if (added.status !== 200) throw new Error(`logging an issue answered ${added.text}`);
}

/** The board's cards as the Site issues page reads them for `email` (or its list's, before). */
async function cardsFor(email: string, source = 'board'): Promise<Card[]> {
  const read = await pageRequest(stack().appUrl, await sessionCookie(email), 'site-issues', {});
  expect(read.status).toBe(200);
  const items = prop(read.body, 'page', 'panel', 'data', source, 'items');
  if (!Array.isArray(items)) throw new Error(`no ${source} items: ${read.text}`);
  return items.map((item: unknown) => ({
    id: String(prop(item, 'id')),
    version: Number(prop(item, 'version')),
    title: String(prop(item, 'body', 'title')),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the feature's own enum
    status: String(prop(item, 'body', 'status')) as IssueStatus,
  }));
}

async function cardNamed(title: string, email = USERS.acmeAdmin.email): Promise<Card> {
  const card = (await cardsFor(email)).find((item) => item.title === title);
  if (!card) throw new Error(`no card ${title}`);
  return card;
}

/** A move through the page submit route, as `email`'s browser would send it. */
async function move(email: string, card: Card, to: IssueStatus) {
  const base = stack().appUrl;
  return call('POST', '/api/eachform/page-submit', {
    base,
    body: {
      surface: 'custom.page',
      feature: issues.feature,
      pageId: 'site-issues',
      slug: 'site-issues',
      pageContext: {},
      formId: 'board',
      idempotencyKey: randomBytes(16).toString('hex'),
      values: {},
      expectedVersion: card.version,
      move: { record: card.id, to },
    },
    headers: browserHeaders(base, await sessionCookie(email)),
  });
}

/** Drags `card`'s grip to the lane labelled `to` with the mouse, in small steps. */
async function drag(page: Page, board: Locator, card: string, to: string): Promise<void> {
  const grip = board.getByRole('button', { name: `Move “${card}”`, exact: true });
  const from = await grip.boundingBox();
  const target = await lane(board, to).boundingBox();
  if (!from || !target) throw new Error('nothing to drag');
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width / 2, target.y + 40, { steps: 12 });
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
    JSON.stringify({ script: 1, steps: [...boardSteps(), ...(Array.isArray(steps) ? steps : [])] }),
  );
  ({ page: admin } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl));
  await admin.setViewportSize({ width: 1280, height: 900 });
  await openStudio(admin);
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
});

describe('E5-2: a board of the organization’s issues by status', () => {
  it('publishes Site issues, once the provider approves its host action, and logs issues', async () => {
    await setPreset('recommended');
    issues = await startSomethingNew(admin, ASK.issues, 'Site issues');
    // Its forms leave a note on the job (jobs.addInternalNote): Recommended reviews host actions.
    await publishFromEditor(admin, '1.0.0', 'review');
    const before = await generation();
    await approveWaiting(eachform, APP_ENV, 'tenant-a', 'publish');
    await nextGeneration(before);
    await liveInEditor(admin);

    const cookie = await sessionCookie(USERS.acmeAdmin.email);
    for (const issue of ISSUES) {
      // oxlint-disable-next-line no-await-in-loop -- six issues, in order
      await logIssue(cookie, issue);
    }
    expect((await cardsFor(USERS.acmeAdmin.email, 'all')).map((card) => card.status)).toEqual(
      ISSUES.map(() => 'open'),
    );
    await admin.goto('/custom/site-issues');
    await admin.getByRole('main').getByRole('heading', { name: 'Site issues', level: 1 }).waitFor();
    await shot(admin, 'before/app-site-issues');
  });

  it('asks Studio for the board and previews it live, where a move is a dry run', async () => {
    await admin.evaluate((key) => localStorage.removeItem(key), CONVERSATIONS_KEY);
    await openStudio(admin);
    await admin.getByRole('button', { name: 'Change Site issues', exact: true }).click();
    await editor(admin).getByLabel('Describe a change').waitFor(LONG);
    await shot(admin, 'before/studio-editor');
    await send(admin, ASK.board, 'draft');

    await preview(admin)
      .getByRole('navigation', { name: 'Preview pages' })
      .getByRole('button', { name: 'Site issues', exact: true })
      .click(LONG);
    const sheet = preview(admin).getByTestId('preview-page');
    await lane(sheet, 'Open').waitFor(LONG);
    // Six open issues; the column shows four and folds the rest.
    expect(await lane(sheet, 'Open').locator('.eachform-board__lane-title').textContent()).toBe(
      'Open, 6 cards',
    );
    expect(await titlesIn(sheet, 'Open')).toHaveLength(4);
    await sheet.getByRole('button', { name: 'Show 2 more' }).waitFor();
    await sheet.getByText('Nothing here').first().waitFor();

    await sheet.getByRole('button', { name: `Move “${HANDRAIL}” to…` }).click();
    const menu = sheet.getByRole('menu');
    expect(await menu.getByRole('menuitem', { name: /^Done/ }).getAttribute('aria-disabled')).toBe(
      'true',
    );
    await menu.getByRole('menuitem', { name: 'In progress' }).click();
    await sheet
      .getByText(`Would move “${HANDRAIL}” to In progress. Only in this preview.`)
      .first()
      .waitFor(LONG);
    expect(await titlesIn(sheet, 'In progress')).toEqual([HANDRAIL]);
    await shot(admin, 'after/preview-live-dry-run');
    // Nothing reached the organization's records.
    expect((await cardsFor(USERS.acmeAdmin.email, 'all')).every((c) => c.status === 'open')).toBe(
      true,
    );
  });

  it('shows the board in edit mode: its columns, card fields and moves', async () => {
    await editor(admin).getByTestId('authoring-edit').click(LONG);
    const board = editor(admin)
      .getByTestId('edit-panel')
      .getByRole('region', { name: 'Board: Issue board' });
    await board.getByLabel('Columns from').waitFor(LONG);
    expect(await board.getByLabel('Columns from').inputValue()).toBe('status');
    expect(await board.getByLabel('Cards per column').inputValue()).toBe('4');
    await board.getByText('Open → In progress').waitFor();
    await board.getByText('In progress → Done').waitFor();
    expect(
      await board.getByRole('list', { name: 'Columns' }).getByRole('listitem').allTextContents(),
    ).toEqual(['Open', 'In progress', 'Done']);
    await board.scrollIntoViewIfNeeded();
    await shot(admin, 'after/studio-edit-board');
    await admin.emulateMedia({ colorScheme: 'dark' });
    await shot(admin, 'after/studio-edit-board-dark');
    await admin.emulateMedia({ colorScheme: 'light' });
    await editor(admin).getByTestId('authoring-edit').click();
  });

  it('publishes the board under Recommended, with no review', async () => {
    const before = await generation();
    await publishFromEditor(admin, '1.1.0', 'permit');
    await liveInEditor(admin);
    await nextGeneration(before);
    expect(await generation()).toBeGreaterThan(before);
  });

  it('lets a supervisor drag a card to the next column, and the move stays', async () => {
    ({ page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl));
    await supervisor.setViewportSize({ width: 1280, height: 900 });
    await supervisor.goto('/custom/site-issues');
    const main = supervisor.getByRole('main');
    await lane(main, 'Open').waitFor(LONG);
    await expectNoOverflow(supervisor, main);
    await shot(supervisor, 'after/app-board-desktop');

    await drag(supervisor, main, HANDRAIL, 'In progress');
    await main.getByText('Drop to move to In progress').waitFor();
    await shot(supervisor, 'after/app-board-dragging');
    await supervisor.mouse.up();
    await main.getByText(`Moved “${HANDRAIL}” to In progress.`).waitFor(LONG);
    expect((await cardNamed(HANDRAIL)).status).toBe('in_progress');
    await supervisor.reload();
    await lane(main, 'In progress').waitFor(LONG);
    expect(await titlesIn(main, 'In progress')).toEqual([HANDRAIL]);
  });

  it('moves a card with the keyboard alone', async () => {
    const main = supervisor.getByRole('main');
    const grip = main.getByRole('button', { name: `Move “${TILE}”`, exact: true });
    await grip.focus();
    await supervisor.keyboard.press('Space');
    await supervisor.keyboard.press('ArrowRight');
    await main.getByText('In progress. Press Space to move it here.').waitFor();
    await shot(supervisor, 'after/app-board-keyboard');
    await supervisor.keyboard.press('Space');
    await main.getByText(`Moved “${TILE}” to In progress.`).waitFor(LONG);
    expect((await cardNamed(TILE)).status).toBe('in_progress');
    // Focus follows the card to its new column.
    expect(await supervisor.evaluate('document.activeElement?.getAttribute("aria-label")')).toBe(
      `Move “${TILE}”`,
    );
  });

  it('keeps a card where it is when dropped on a column it cannot move to', async () => {
    const main = supervisor.getByRole('main');
    await drag(supervisor, main, TILE, 'Open');
    await supervisor.mouse.up();
    await main.getByText('Cards in In progress can’t move to Open.').waitFor();
    expect(await titlesIn(main, 'In progress')).toContain(TILE);
    await shot(supervisor, 'after/app-board-refused-drop');
    // The server refuses a move the board does not declare, whoever sends it, and changes nothing.
    const tile = await cardNamed(TILE);
    const undeclared = await move(USERS.acmeAdmin.email, tile, 'open');
    expect({ status: undeclared.status, code: prop(undeclared.body, 'code') }).toEqual({
      status: 409,
      code: 'transition_not_allowed',
    });
    const technician = await move(USERS.acmeTech1.email, tile, 'done');
    expect(technician.status).toBe(404);
    expect(await cardNamed(TILE)).toEqual(tile);
  });

  it('refuses a move made on a stale board, and the card does not stick', async () => {
    const main = supervisor.getByRole('main');
    // Meanwhile, someone else finishes the roof hatch from another screen.
    const hatch = await cardNamed(HATCH);
    expect((await move(USERS.acmeAdmin.email, hatch, 'in_progress')).status).toBe(200);
    const started = await cardNamed(HATCH);
    expect((await move(USERS.acmeAdmin.email, started, 'done')).status).toBe(200);
    // The supervisor's board still shows it open; they move it on to In progress.
    expect(await titlesIn(main, 'Open')).toContain(HATCH);
    await main.getByRole('button', { name: `Move “${HATCH}” to…` }).click();
    await main.getByRole('menu').getByRole('menuitem', { name: 'In progress' }).click();
    await main
      .getByRole('alert')
      .getByText(
        `“${HATCH}” changed since the board loaded, so it didn’t move. The board shows where it is now.`,
      )
      .waitFor(LONG);
    expect(await titlesIn(main, 'Done')).toEqual([HATCH]);
    expect(await titlesIn(main, 'In progress')).not.toContain(HATCH);
    await shot(supervisor, 'after/app-board-stale-refused');
    expect((await cardNamed(HATCH)).status).toBe('done');
  });

  it('fits a phone: one lane at a time, nothing cut off', async () => {
    await supervisor.setViewportSize({ width: 390, height: 844 });
    await supervisor.reload();
    const main = supervisor.getByRole('main');
    await lane(main, 'Open').waitFor(LONG);
    await expectNoOverflow(supervisor, main);
    await shot(supervisor, 'after/app-board-390');
    await main.getByRole('button', { name: `Move “${HANDRAIL}” to…` }).click();
    await main.getByRole('menu').waitFor();
    await shot(supervisor, 'after/app-board-390-menu');
    await supervisor.keyboard.press('Escape');
    await expect(main.getByRole('menu').count()).resolves.toBe(0);
  });
});

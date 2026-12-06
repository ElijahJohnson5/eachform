// E6-p (ADR-0031): a tenant admin rearranges FieldOps's job page from Studio, with no host code
// for the tenant. On the job page they open Customize and choose Rearrange, keep the layout with their
// Equipment management, and arrange the cards in the region editor: the checklist first with the
// keyboard, their equipment list beside it, the summary hidden; a card dragged beside another,
// then the change discarded. The page behind the drawer previews each arrangement in place with
// their own data. In the chat they say it in words instead, and the page follows. Publishing a
// layout always waits for review (`region.replace` is reviewed under every preset): the provider
// reads "How the page changes" in the Console and approves, and the organization's supervisors
// get the reshape while another organization keeps FieldOps's page, a technician the host keeps
// off the job gets no page and no data, a second layout of the page from another customization
// is refused at publish, and disabling the layout brings FieldOps's page back.
//
// Everything is real: management, the build worker, the runtime in managed mode, the built
// reference app with its Studio relay on the scripted adapter, Postgres, S3 and Chromium, on the
// E3-c stack with its own control database. Set E2E_SCREENS to a directory with `before/` and
// `after/` to keep screenshots.
import { readFileSync, writeFileSync } from 'node:fs';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { JOBS, USERS } from './harness.ts';
import { REPO } from './managed/stack.ts';
import { signIn } from './pages.ts';
import { waitingReview } from './reviews.ts';
import { installations, setPreset, startBlankStack } from './studio-blank/stack.ts';
import { liveInEditor } from './studio-blank/steps.ts';
import {
  APP_ENV,
  eachform,
  generation,
  installBase,
  nextGeneration,
  prop,
  stack,
  stopStack,
} from './studio-draft-publish/stack.ts';
import {
  addEquipment,
  ASK_PHOTOS_FIRST,
  cellsAre,
  cellsBecome,
  editorCards,
  openPublish,
  regionCells,
  regionEditor,
  regionSteps,
  reviewPage,
  SUITE,
} from './studio-regions/steps.ts';
import { editor, LONG, send } from './studio-ui.ts';

const SCREENS = process.env['E2E_SCREENS'];
const JOB = JOBS.acmeCommercialHigh.id;
const CHOICE_KEY = 'eachform.studio.regions';
const CONVERSATIONS_KEY = 'eachform.studio.conversations';
const ARRANGED = ['block:jobChecklist', 'content', 'block:jobPhotos'];
const IN_WORDS = ['block:jobPhotos', 'block:jobChecklist', 'content'];

let browser: Browser;
let admin: Page;

async function shot(page: Page, name: string, fullPage = false): Promise<void> {
  if (SCREENS !== undefined) await page.screenshot({ path: `${SCREENS}/${name}.png`, fullPage });
}

/** Opens the job page, Customize, and Rearrange on the job page's Home in Studio. */
async function rearrange(page: Page, name?: string): Promise<void> {
  await page.goto(`/jobs/${JOB}`);
  await page.getByRole('heading', { level: 1 }).waitFor();
  await page.getByRole('button', { name: 'Customize' }).click();
  const card = page.getByTestId('studio-rearrange');
  await card.waitFor(LONG);
  if (name !== undefined) await shot(page, name);
  await card.getByRole('button', { name: 'Rearrange' }).click();
}

beforeAll(async () => {
  browser = await chromium.launch();
  const base = await startBlankStack(browser, SUITE);
  // This suite's step first; the app reads its script when it first serves Studio.
  const path = `${REPO}target/e2e-managed-${SUITE.name}/authoring.script.json`;
  const written: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const steps = prop(written, 'steps');
  writeFileSync(
    path,
    JSON.stringify({
      script: 1,
      steps: [...regionSteps(), ...(Array.isArray(steps) ? steps : [])],
    }),
  );
  // The organization runs the provider's Equipment management, with a torque wrench on the job.
  const before = await generation();
  await installBase(base);
  await nextGeneration(before);
  await addEquipment(USERS.acmeAdmin.email, JOB, 'Torque wrench');
  await setPreset('recommended');
  ({ page: admin } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl));
  await admin.setViewportSize({ width: 1440, height: 960 });
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
});

describe('E6-p: a tenant admin rearranges the job page from Studio', () => {
  it('arranges the cards in the region editor and previews them in place', async () => {
    await admin.goto(`/jobs/${JOB}`);
    expect(await regionCells(admin)).toEqual([]);
    await shot(admin, 'before/app-job-page');
    await rearrange(admin, 'before/studio-job-page-home');
    const start = admin.getByTestId('region-start');
    const keep = start.getByRole('group', { name: 'Keep the layout with' });
    expect(await keep.getByRole('radio', { name: 'Equipment management' }).isChecked()).toBe(true);
    await keep.getByRole('radio', { name: 'A new customization' }).waitFor();
    await shot(admin, 'after/studio-rearrange-choose');
    await start.getByRole('button', { name: 'Start arranging' }).click();

    const arranger = regionEditor(admin);
    await arranger.getByRole('heading', { name: 'Rearrange the job page' }).waitFor(LONG);
    expect(await editorCards(admin)).toEqual([
      'block:jobSummary',
      'block:jobPhotos',
      'block:jobChecklist',
    ]);
    await shot(admin, 'before/studio-region-editor');

    // The checklist first, with the keyboard alone.
    await arranger.getByRole('button', { name: /^Move Checklist/ }).focus();
    await admin.keyboard.press('Space');
    await admin.keyboard.press('ArrowUp');
    await admin.keyboard.press('ArrowUp');
    await admin.keyboard.press('Space');
    expect(await arranger.getByTestId('region-announce').textContent()).toContain(
      'Checklist dropped',
    );
    // The equipment list beside it, and the summary off the page.
    await arranger.getByRole('button', { name: 'Checklist', exact: true }).click();
    await arranger.getByRole('button', { name: 'Beside Checklist' }).click();
    await arranger.getByRole('button', { name: 'Hide Summary' }).click();
    expect(await editorCards(admin)).toEqual([
      'block:jobChecklist',
      'view:equipment',
      'block:jobPhotos',
    ]);
    expect(await arranger.getByTestId('region-state').textContent()).toBe('Not saved yet');
    // The page behind previews it before it is saved.
    expect(await cellsAre(admin, ARRANGED)).toEqual(ARRANGED);

    await arranger.getByTestId('region-save').click();
    await arranger
      .getByTestId('region-state')
      .getByText(/^Saved in draft/)
      .waitFor(LONG);
    // Saved, the list shows the organization's own equipment, in the page's own card.
    expect(await cellsAre(admin, ARRANGED)).toEqual(ARRANGED);
    const main = admin.getByRole('main');
    await main.getByText('Torque wrench').waitFor(LONG);
    await main.getByText('Previewing draft', { exact: false }).first().waitFor();
    await shot(admin, 'after/studio-region-editor-saved');
    await shot(admin, 'after/app-job-page-in-place', true);

    // A card dragged onto another goes beside it; discarding brings the saved draft back.
    await arranger
      .locator('[data-card="block:jobPhotos"]')
      .dragTo(arranger.locator('[data-card="block:jobChecklist"]'));
    expect(await editorCards(admin)).toEqual([
      'block:jobChecklist',
      'block:jobPhotos',
      'view:equipment',
    ]);
    expect(await cellsAre(admin, ['block:jobChecklist', 'block:jobPhotos', 'content'])).toEqual([
      'block:jobChecklist',
      'block:jobPhotos',
      'content',
    ]);
    await arranger.getByRole('button', { name: 'Discard changes' }).click();
    expect(await editorCards(admin)).toEqual([
      'block:jobChecklist',
      'view:equipment',
      'block:jobPhotos',
    ]);
    expect(await cellsAre(admin, ARRANGED)).toEqual(ARRANGED);
  });

  it('says beside the layout why a save was refused, and keeps the arrangement', async () => {
    const arranger = regionEditor(admin);
    // A layout naming a card the job page doesn't have: FieldOps's real checker refuses it.
    const ops = '**/api/eachform/studio/authoring/conversations/*/ops';
    await admin.route(ops, async (route) => {
      const body: unknown = route.request().postDataJSON();
      const batch = prop(body, 'ops', 'ops');
      const layout = Array.isArray(batch) ? prop(batch[0], 'definition', 'layout') : undefined;
      if (Array.isArray(layout)) layout.push({ cells: [{ block: 'jobInvoice' }] });
      await route.continue({ postData: JSON.stringify(body) });
    });
    await arranger.getByRole('button', { name: 'Hide Photos' }).click();
    const kept = await editorCards(admin);
    const answered = admin.waitForResponse(
      (response) => response.url().endsWith('/ops') && response.request().method() === 'POST',
    );
    await arranger.getByTestId('region-save').click();
    expect((await answered).status()).toBe(409);
    await arranger.getByTestId('region-save').and(admin.locator(':enabled')).waitFor(LONG);
    await shot(admin, 'after/studio-region-refused');
    await admin.emulateMedia({ colorScheme: 'dark' });
    await admin.waitForTimeout(300); // buttons ease their colors over 120 ms
    await shot(admin, 'after/studio-region-refused-dark');
    await admin.emulateMedia({ colorScheme: 'light' });

    const refused = arranger.getByTestId('region-refused');
    await refused.waitFor(LONG);
    expect(await refused.getAttribute('role')).toBe('alert');
    expect(await refused.textContent()).toBe(
      'Studio couldn’t make that change. The layout has a card this page doesn’t have. Your draft is unchanged. Arrange the page’s own cards, or choose Usual layout and start again.',
    );
    expect(await admin.evaluate("document.activeElement?.getAttribute('data-testid')")).toBe(
      'region-refused',
    );
    // The admin's arrangement stays, unsaved, to fix; the page behind still previews it.
    expect(await editorCards(admin)).toEqual(kept);
    expect(await arranger.getByTestId('region-state').textContent()).toBe('Not saved yet');
    await admin.unroute(ops);
    await arranger.getByRole('button', { name: 'Discard changes' }).click();
    expect(await refused.count()).toBe(0);
    expect(await cellsAre(admin, ARRANGED)).toEqual(ARRANGED);
  });

  it('rearranges the page in words, and the page follows', async () => {
    await editor(admin).getByRole('tab', { name: 'Chat' }).click();
    await send(admin, ASK_PHOTOS_FIRST, 'draft');
    expect(await cellsAre(admin, IN_WORDS)).toEqual(IN_WORDS);
    await editor(admin).getByRole('tab', { name: 'Changes' }).click();
    await editor(admin).getByText('Rearranges the job page', { exact: false }).first().waitFor();
    await editor(admin).getByRole('tab', { name: 'Layout' }).click();
    expect(await editorCards(admin)).toEqual([
      'block:jobPhotos',
      'block:jobChecklist',
      'view:equipment',
    ]);
    await shot(admin, 'after/studio-region-in-words');

    // Narrow and dark: the editor stays usable at 390 px, in the drawer's dark theme.
    await admin.emulateMedia({ colorScheme: 'dark' });
    await admin.waitForTimeout(300); // buttons ease their colors over 120 ms
    await shot(admin, 'after/studio-region-editor-dark');
    await admin.setViewportSize({ width: 390, height: 844 });
    await regionEditor(admin).getByTestId('region-save').waitFor();
    const sideways: unknown = await admin.evaluate(
      'document.documentElement.scrollWidth - window.innerWidth',
    );
    expect(Number(sideways)).toBeLessThanOrEqual(0);
    await shot(admin, 'after/studio-region-editor-phone-dark');
    await admin.emulateMedia({ colorScheme: 'light' });
    await shot(admin, 'after/studio-region-editor-phone');
    await admin.setViewportSize({ width: 1440, height: 960 });
  });

  it('publishes the layout after the provider reviews it in the Console', async () => {
    const dialog = await openPublish(admin);
    await dialog.getByRole('heading', { name: 'Publish to your team?' }).waitFor(LONG);
    await dialog
      .getByTestId('policy-outlook')
      .and(admin.locator('[data-outcome="review"]'))
      .waitFor(LONG);
    // What changes is the page's layout, said as such (not "nothing your team sees changes").
    expect(await dialog.getByTestId('review-changes').textContent()).toContain(
      'Rearranges the job page.',
    );
    await shot(admin, 'after/studio-publish-dialog');
    await dialog.getByRole('button', { name: 'Publish', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });

    let review = await waitingReview(eachform, APP_ENV, 'tenant-a', 'publish');
    const deadline = Date.now() + 60_000;
    while (review === undefined && Date.now() < deadline) {
      // oxlint-disable-next-line no-await-in-loop -- polling until the request is recorded
      await admin.waitForTimeout(500);
      // oxlint-disable-next-line no-await-in-loop -- polling until the request is recorded
      review = await waitingReview(eachform, APP_ENV, 'tenant-a', 'publish');
    }
    if (review === undefined) throw new Error('the layout does not wait for review');
    const owner = await reviewPage(browser, String(review['id']));
    const change = owner
      .locator('section')
      .filter({ has: owner.getByRole('heading', { name: 'How the page changes' }) });
    await change
      .getByText(/^Rearranges the job page: Photos, then Checklist and .+ side by side\. Hides /)
      .waitFor();
    await change.getByTestId('region-sketch').waitFor();
    await owner.setViewportSize({ width: 1280, height: 900 });
    await shot(owner, 'after/console-review-layout', true);
    const before = await generation();
    const id = String(review['id']);
    await owner.getByRole('button', { name: 'Approve and publish' }).click();
    // Until the approval is recorded: the request leaves the provider's queue.
    let waiting: unknown = review;
    const approving = Date.now() + 60_000;
    while (waiting !== undefined && Date.now() < approving) {
      // oxlint-disable-next-line no-await-in-loop -- polling until the approval is recorded
      await admin.waitForTimeout(500);
      // oxlint-disable-next-line no-await-in-loop -- polling until the approval is recorded
      const now = await waitingReview(eachform, APP_ENV, 'tenant-a', 'publish');
      waiting = now !== undefined && String(now['id']) === id ? now : undefined;
    }
    await owner.context().close();
    expect(waiting).toBeUndefined();
    expect(await nextGeneration(before)).toBeGreaterThan(before);
    await liveInEditor(admin);
  });

  it('gives the organization the reshape and nobody else', async () => {
    const supervisor = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    expect(await cellsBecome(supervisor.page, JOB, IN_WORDS)).toEqual(IN_WORDS);
    await supervisor.page.getByText('Torque wrench').waitFor();
    expect(await supervisor.page.getByText('Previewing draft').count()).toBe(0);
    await shot(supervisor.page, 'after/app-job-page-published', true);
    await supervisor.page.setViewportSize({ width: 390, height: 844 });
    await shot(supervisor.page, 'after/app-job-page-published-phone', true);
    await supervisor.page.context().close();

    const birch = await signIn(browser, USERS.birchSupervisor.email, stack().appUrl);
    expect(await cellsBecome(birch.page, JOBS.birchCommercialHigh.id, [])).toEqual([]);
    expect(await birch.page.getByText('Equipment on this job').count()).toBe(0);
    await birch.page.context().close();

    // A technician the host keeps off the job: no page, and nothing of the layout or its data.
    const denied = await signIn(browser, USERS.acmeTech2.email, stack().appUrl);
    const response = await denied.page.goto(`/jobs/${JOB}`);
    expect(response?.status()).toBe(404);
    const html = await denied.page.content();
    expect(html).not.toContain('Torque wrench');
    expect(html).not.toContain(JOBS.acmeCommercialHigh.customerName);
    await denied.page.context().close();
  });

  it('refuses a second layout of the page from another customization', async () => {
    await admin.evaluate(
      (keys) => {
        for (const key of keys) localStorage.removeItem(key);
      },
      [CHOICE_KEY, CONVERSATIONS_KEY],
    );
    await rearrange(admin);
    const start = admin.getByTestId('region-start');
    await start.getByRole('radio', { name: 'A new customization' }).check();
    await start.getByRole('button', { name: 'Start arranging' }).click();
    const arranger = regionEditor(admin);
    await arranger.getByRole('heading', { name: 'Rearrange the job page' }).waitFor(LONG);
    await arranger.getByRole('button', { name: 'Hide Summary' }).click();
    await arranger.getByTestId('region-save').click();
    await arranger
      .getByTestId('region-state')
      .getByText(/^Saved in draft/)
      .waitFor(LONG);

    const dialog = await openPublish(admin);
    // The checked version's preview says why it cannot be published, and offers no Publish.
    await dialog
      .getByRole('alert')
      .filter({ hasText: /^This version can’t be published: .*already rearranges the job page/ })
      .waitFor(LONG);
    expect(await dialog.getByRole('button', { name: 'Publish', exact: true }).count()).toBe(0);
    // It names the customization that holds the page as Home does, never by its id.
    const refusal =
      (await dialog
        .getByRole('alert')
        .filter({ hasText: /already rearranges the job page/ })
        .textContent()) ?? '';
    expect(refusal).toContain('“Equipment management”, from your provider, already rearranges');
    expect(refusal).not.toContain('equipment-management');
    await shot(admin, 'after/studio-second-layout-refused');
    await admin.keyboard.press('Escape');
    // Nothing was requested: the organization still runs the one layout.
    expect(Object.keys(await installations('tenant-a'))).toEqual(['equipment-management']);
  });

  it('brings FieldOps’s page back when the layout is disabled', async () => {
    const before = await generation();
    await eachform(
      'publisher',
      'disable',
      'equipment-management',
      ...APP_ENV,
      '--tenant',
      'tenant-a',
      '--reason',
      'E6-p fallback check',
      '--yes',
    );
    await nextGeneration(before);
    const supervisor = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    expect(await cellsBecome(supervisor.page, JOB, [])).toEqual([]);
    await supervisor.page.getByRole('heading', { name: 'Details' }).first().waitFor();
    await shot(supervisor.page, 'after/app-job-page-disabled');
    await supervisor.page.context().close();
  });
});

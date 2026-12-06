// E6-n (ADR-0041): a tenant admin arranges FieldOps's main menu from Studio, in place, with no
// host code for the tenant. From the menu itself ("Arrange this menu" under More) Studio opens its
// menu editor on a new customization, "Our menu": Equipment first with the keyboard alone,
// Customers renamed Clients and grouped under "Office" with Equipment needing attention dragged
// in, Team hidden; Jobs and Customize stay locked. The menu behind the drawer previews each change
// only to the admin. Hiding one of FieldOps's entries is reviewed under Recommended: the provider
// reads "How the menu changes" in the Console and approves. Then the organization's supervisors
// get the menu on desktop and phone while another organization keeps FieldOps's; Team's page
// still opens for a supervisor and stays refused to a technician (hiding is not access); a second
// arrangement from another customization is refused naming "Our menu"; and publishing the usual
// order from the editor gives FieldOps's menu back.
//
// Everything is real: management, the build worker, the runtime in managed mode, the built
// reference app with its Studio relay on the scripted adapter, Postgres, S3 and Chromium, on the
// E3-c stack with its own control database. Set E2E_SCREENS to a directory with `before/` and
// `after/` to keep screenshots.
import { readFileSync, writeFileSync } from 'node:fs';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { USERS } from './harness.ts';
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
  ASK_HIDE_CUSTOMERS,
  editorRows,
  menuEditor,
  navBecomes,
  navigationSteps,
  navOrder,
  openMenuRows,
  sticksOut,
  SUITE,
} from './studio-navigation/steps.ts';
import { openPublish, reviewPage } from './studio-regions/steps.ts';
import { editor, LONG, send, startConversation } from './studio-ui.ts';

const SCREENS = process.env['E2E_SCREENS'];
const USUAL_ADMIN = ['Jobs', 'Customers', 'Team', 'Equipment', '[More]', 'Customize'];
const ARRANGED_ADMIN = ['Jobs', 'Equipment', '[Office]', '[More]', 'Customize'];
const ARRANGED = ['Jobs', 'Equipment', '[Office]'];
const OFFICE = ['Equipment needing attention', 'Clients'];

let browser: Browser;
let admin: Page;

async function shot(page: Page, name: string, fullPage = false): Promise<void> {
  if (SCREENS !== undefined) await page.screenshot({ path: `${SCREENS}/${name}.png`, fullPage });
}

/** Polls the Console's queue until the organization's publish waits for review. */
async function reviewRequest(): Promise<string> {
  const deadline = Date.now() + 60_000;
  let review = await waitingReview(eachform, APP_ENV, 'tenant-a', 'publish');
  while (review === undefined && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling until the request is recorded
    await admin.waitForTimeout(500);
    // oxlint-disable-next-line no-await-in-loop -- polling until the request is recorded
    review = await waitingReview(eachform, APP_ENV, 'tenant-a', 'publish');
  }
  if (review === undefined) throw new Error('hiding a menu entry does not wait for review');
  return String(review['id']);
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
      steps: [...navigationSteps(), ...(Array.isArray(steps) ? steps : [])],
    }),
  );
  // The organization runs the provider's Equipment management: two pages in the menu.
  const before = await generation();
  await installBase(base);
  await nextGeneration(before);
  await setPreset('recommended');
  ({ page: admin } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl));
  await admin.setViewportSize({ width: 1440, height: 960 });
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
});

describe('E6-n: a tenant admin arranges the main menu from Studio', () => {
  it('arranges the menu in the menu editor and previews it in place', async () => {
    await admin.goto('/jobs');
    expect(await navBecomes(admin, USUAL_ADMIN, true)).toEqual(USUAL_ADMIN);
    await shot(admin, 'before/app-nav-admin');
    expect(await openMenuRows(admin, 'More')).toEqual(['Equipment needing attention']);
    await shot(admin, 'before/app-nav-admin-more');
    await admin.keyboard.press('Escape');
    await admin.setViewportSize({ width: 390, height: 844 });
    expect(await openMenuRows(admin, 'Menu')).toEqual([
      'Customers',
      'Team',
      'Equipment',
      'Equipment needing attention',
    ]);
    await shot(admin, 'before/app-nav-admin-phone');
    await admin.keyboard.press('Escape');
    await admin.setViewportSize({ width: 1440, height: 960 });
    await openMenuRows(admin, 'More');
    await admin.getByRole('button', { name: 'Arrange this menu' }).click();

    const arranger = menuEditor(admin);
    await arranger.getByRole('heading', { name: 'Arrange the main menu' }).waitFor(LONG);
    expect(await editorRows(admin)).toEqual([
      'entry:jobs',
      'entry:customers',
      'entry:team',
      'page:equipment',
      'page:equipment-attention',
      'entry:customize',
    ]);
    // The entries FieldOps keeps in place are locked, and say so.
    const locked = arranger.getByTestId('menu-locked');
    expect(await locked.count()).toBe(2);
    await locked.first().getByText('FieldOps keeps this one in place').waitFor();
    expect(await locked.first().getByRole('button').count()).toBe(0);
    await shot(admin, 'before/studio-menu-editor');

    // Equipment first, with the keyboard alone; focus stays on its handle.
    await arranger.getByRole('button', { name: /^Move Equipment, 3 of 4/ }).focus();
    await admin.keyboard.press('Space');
    expect(await arranger.getByTestId('menu-announce').textContent()).toContain(
      'Equipment picked up, 3 of 4 in the menu',
    );
    await admin.keyboard.press('ArrowUp');
    await admin.keyboard.press('ArrowUp');
    await admin.keyboard.press('Space');
    expect(await arranger.getByTestId('menu-announce').textContent()).toBe(
      'Equipment dropped: 1 of 4 in the menu.',
    );
    expect(
      await admin.evaluate('document.activeElement?.getAttribute("aria-label") ?? ""'),
    ).toMatch(/^Move Equipment, 1 of 4/);

    // Customers renamed Clients, in a group of its own renamed Office.
    await arranger.getByRole('button', { name: 'Rename Customers' }).click();
    await arranger.getByRole('textbox', { name: 'New name for Customers' }).fill('Clients');
    await admin.keyboard.press('Enter');
    await arranger
      .locator('[data-link="entry:customers"]')
      .getByRole('button', { name: 'Group' })
      .click();
    await arranger.getByRole('button', { name: 'Rename the group “Tools”' }).click();
    await arranger.getByRole('textbox', { name: 'New name for the group “Tools”' }).fill('Office');
    await admin.keyboard.press('Enter');
    // Equipment needing attention dragged into it, and Team hidden.
    await arranger
      .locator('[data-link="page:equipment-attention"]')
      .dragTo(arranger.locator('[data-link="entry:customers"]'));
    await arranger.getByRole('button', { name: 'Hide Team from the menu' }).click();
    expect(await editorRows(admin)).toEqual([
      'entry:jobs',
      'page:equipment',
      '[Office]',
      'page:equipment-attention',
      'entry:customers',
      'entry:customize',
    ]);
    await arranger.getByTestId('menu-hidden').getByText('Team').waitFor();
    expect(await arranger.getByTestId('menu-state').textContent()).toBe('Not saved yet');

    // The menu behind Studio follows before it is saved, marked as a draft.
    expect(await navBecomes(admin, ARRANGED_ADMIN)).toEqual(ARRANGED_ADMIN);
    const nav = admin.getByRole('navigation', { name: 'Main' });
    await nav.getByText('Draft menu').waitFor();
    await shot(admin, 'after/studio-menu-editor');

    await arranger.getByTestId('menu-save').click();
    await arranger
      .getByTestId('menu-state')
      .getByText(/^Saved in draft/)
      .waitFor(LONG);
    expect(await navOrder(admin)).toEqual(ARRANGED_ADMIN);
    await arranger.getByRole('button', { name: 'See it in the menu' }).click();
    const back = admin.getByRole('button', { name: 'Back to Studio' });
    await back.waitFor();
    expect(await openMenuRows(admin, 'Office')).toEqual(OFFICE);
    await admin.waitForTimeout(300); // the preview bar fades in
    await shot(admin, 'after/app-nav-in-place');
    await back.click();
    await arranger.waitFor();

    // Narrow and dark: the editor stays usable at 390 px, in the drawer's dark theme.
    await admin.emulateMedia({ colorScheme: 'dark' });
    await admin.waitForTimeout(300); // buttons ease their colors over 120 ms
    await shot(admin, 'after/studio-menu-editor-dark');
    await admin.setViewportSize({ width: 390, height: 844 });
    await menuEditor(admin).getByTestId('menu-save').waitFor();
    expect(await sticksOut(admin)).toEqual([]);
    await shot(admin, 'after/studio-menu-editor-phone-dark');
    await admin.emulateMedia({ colorScheme: 'light' });
    await shot(admin, 'after/studio-menu-editor-phone');
    await admin.setViewportSize({ width: 1440, height: 960 });
  });

  it('publishes the menu after the provider reviews the hidden entry in the Console', async () => {
    const dialog = await openPublish(admin);
    await dialog.getByRole('heading', { name: 'Publish to your team?' }).waitFor(LONG);
    await dialog
      .getByTestId('policy-outlook')
      .and(admin.locator('[data-outcome="review"]'))
      .waitFor(LONG);
    const changes = (await dialog.getByTestId('review-changes').textContent()) ?? '';
    expect(changes).toContain('Arranges the main menu.');
    expect(changes).toContain('Hides “Team” from the main menu.');
    expect(changes).not.toContain('app.navigation');
    await shot(admin, 'after/studio-publish-dialog');
    await dialog.getByRole('button', { name: 'Publish', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });

    const id = await reviewRequest();
    const owner = await reviewPage(browser, id);
    const change = owner
      .locator('section')
      .filter({ has: owner.getByRole('heading', { name: 'How the menu changes' }) });
    const sentence =
      (await change.getByTestId('menu-arrangement').locator('figcaption').textContent()) ?? '';
    expect(sentence).toMatch(/^Arranges the main menu: Jobs, Equipment, “Office” \(/);
    expect(sentence).toContain('Shows Customers as “Clients”.');
    expect(sentence).toContain('Hides Team.');
    expect(sentence).not.toMatch(/app\.navigation|entry:|customers/);
    await change.getByTestId('menu-sketch').waitFor();
    await change.getByText('Hiding a link only changes the menu', { exact: false }).waitFor();
    await owner.setViewportSize({ width: 1280, height: 900 });
    await shot(owner, 'after/console-review-menu', true);
    const before = await generation();
    await owner.getByRole('button', { name: 'Approve and publish' }).click();
    let waiting: unknown = id;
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

  it('gives the organization’s supervisors the menu on desktop and phone, and nobody else', async () => {
    const { page } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/jobs');
    expect(await navBecomes(page, ARRANGED, true)).toEqual(ARRANGED);
    expect(await page.getByText('Draft menu').count()).toBe(0);
    expect(await openMenuRows(page, 'Office')).toEqual(OFFICE);
    await shot(page, 'after/app-nav-supervisor');
    await page.keyboard.press('Escape');

    await page.setViewportSize({ width: 390, height: 844 });
    expect(await navOrder(page)).toEqual(['Jobs', '[Menu]']);
    expect(await openMenuRows(page, 'Menu')).toEqual(['Equipment', 'Office:', ...OFFICE]);
    expect(await sticksOut(page)).toEqual([]);
    await shot(page, 'after/app-nav-supervisor-phone');
    await page.context().close();

    const birch = await signIn(browser, USERS.birchSupervisor.email, stack().appUrl);
    await birch.page.setViewportSize({ width: 1280, height: 900 });
    await birch.page.goto('/jobs');
    expect(await navOrder(birch.page)).toEqual(['Jobs', 'Customers', 'Team']);
    await shot(birch.page, 'after/app-nav-birch');
    await birch.page.context().close();
  });

  it('keeps hiding Team presentation: its page opens for who the app allows, and only them', async () => {
    const supervisor = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    const allowed = await supervisor.page.goto('/team');
    expect(allowed?.status()).toBe(200);
    await supervisor.page.getByRole('heading', { name: 'Team', level: 1 }).waitFor();
    expect(await navOrder(supervisor.page)).not.toContain('Team');
    await supervisor.page.context().close();

    const technician = await signIn(browser, USERS.acmeTech1.email, stack().appUrl);
    const refused = await technician.page.goto('/team');
    expect(refused?.status()).toBe(404);
    await technician.page.context().close();
  });

  it('refuses a second arrangement of the menu from another customization, naming it', async () => {
    await startConversation(admin, 'equipment-management');
    await send(admin, ASK_HIDE_CUSTOMERS, 'draft');
    const dialog = await openPublish(admin);
    const alert = dialog
      .getByRole('alert')
      .filter({ hasText: /^This version can’t be published: .*already arranges the main menu/ });
    await alert.waitFor(LONG);
    const refusal = (await alert.textContent()) ?? '';
    expect(refusal).toContain('“Our menu” already arranges the main menu for your organization');
    expect(refusal).toContain('a menu has one arrangement at a time');
    expect(refusal).not.toMatch(/studio-|app\.navigation/);
    expect(await dialog.getByRole('button', { name: 'Publish', exact: true }).count()).toBe(0);
    await shot(admin, 'after/studio-second-menu-refused');
    await admin.keyboard.press('Escape');
    await editor(admin).waitFor();
    expect(Object.keys(await installations('tenant-a'))).toHaveLength(2);
  });

  it('gives FieldOps’s menu back when the admin publishes the usual order', async () => {
    // From the menu again: Studio opens the customization that arranges it, "Our menu".
    await admin.goto('/jobs');
    await openMenuRows(admin, 'More');
    await admin.getByRole('button', { name: 'Arrange this menu' }).click();
    const arranger = menuEditor(admin);
    await arranger.getByRole('heading', { name: 'Arrange the main menu' }).waitFor(LONG);
    expect(await editorRows(admin)).toEqual([
      'entry:jobs',
      'page:equipment',
      '[Office]',
      'page:equipment-attention',
      'entry:customers',
      'entry:customize',
    ]);
    await arranger.getByRole('button', { name: 'Usual order' }).click();
    expect(await editorRows(admin)).toEqual([
      'entry:jobs',
      'entry:customers',
      'entry:team',
      'page:equipment',
      'page:equipment-attention',
      'entry:customize',
    ]);
    expect(await navBecomes(admin, USUAL_ADMIN)).toEqual(USUAL_ADMIN);
    await arranger.getByTestId('menu-save').click();
    await arranger
      .getByTestId('menu-state')
      .getByText(/^Saved in draft/)
      .waitFor(LONG);
    expect(await arranger.getByTestId('menu-refused').count()).toBe(0);
    expect(await arranger.getByRole('button', { name: 'Usual order' }).count()).toBe(0);

    // Showing every link again changes only the order: Recommended publishes it at once.
    const before = await generation();
    await editor(admin).getByRole('button', { name: 'Publish', exact: true }).click();
    const dialog = admin.getByRole('dialog', { name: 'Publish to your team?' });
    await dialog
      .getByTestId('policy-outlook')
      .and(admin.locator('[data-outcome="permit"]'))
      .waitFor(LONG);
    await dialog.getByRole('button', { name: 'Publish', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await liveInEditor(admin);
    await nextGeneration(before);

    const supervisor = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await supervisor.page.setViewportSize({ width: 1280, height: 900 });
    await supervisor.page.goto('/jobs');
    const usual = ['Jobs', 'Customers', 'Team', 'Equipment', '[More]'];
    expect(await navBecomes(supervisor.page, usual, true)).toEqual(usual);
    await shot(supervisor.page, 'after/app-nav-usual-again');
    await supervisor.page.context().close();
  });
});

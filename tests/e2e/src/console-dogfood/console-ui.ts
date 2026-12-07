// What people do in the Console's own UI in the DF-9 story, as browser steps: sign in, open
// Studio's drawer with Customize, describe a new feature, publish it, use a template, turn a
// feature off and on, and decide a review. Selectors are the ones a person uses (headings,
// labelled controls, button names); Studio's `data-testid`s mark its regions and states.
import { mkdirSync } from 'node:fs';

import type { Browser, Locator, Page } from 'playwright';

import { editor, editorStatus, LONG } from '../studio-ui.ts';
import { PASSWORD } from './stack.ts';

/** Screenshots of each step for the report (light theme), when E2E_SCREENS names a directory. */
const SCREENS = process.env['E2E_SCREENS'];

export async function shoot(page: Page, name: string): Promise<void> {
  if (SCREENS === undefined || SCREENS === '') return;
  mkdirSync(SCREENS, { recursive: true });
  await page.screenshot({ path: `${SCREENS}/${name}.png`, fullPage: true });
}

/** A fresh, light-themed browser context on the Console, signed in as `email`. */
export async function signIn(browser: Browser, base: string, email: string): Promise<Page> {
  const context = await browser.newContext({
    baseURL: base,
    colorScheme: 'light',
    viewport: { width: 1400, height: 1000 },
  });
  const page = await context.newPage();
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/dashboard');
  return page;
}

/** Studio's drawer. */
export function drawer(page: Page) {
  return page.getByRole('dialog', { name: 'Customize Eachform' });
}

/** **Customize** in the header opens the drawer on Studio's Home. */
export async function openCustomize(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Customize', exact: true }).click();
  await drawer(page).waitFor();
}

/**
 * Describes a new feature on Home and starts it; waits for Studio's first draft.
 */
export async function startNewFeature(page: Page, message: string, name: string): Promise<void> {
  const panel = drawer(page);
  await panel.getByRole('heading', { name: 'Your customizations' }).waitFor(LONG);
  // With features of its own, Home's prompt changes one of them: "Start something new" opens the
  // prompt for a new one.
  const sheet = panel.getByRole('button', { name: 'Describe what you need' });
  if ((await sheet.count()) > 0) await sheet.click();
  await panel.getByLabel('What should your new feature do?').fill(message);
  await panel.getByLabel('Called').fill(name);
  const started = page.waitForResponse(
    (response) =>
      response.url().endsWith('/studio/authoring/conversations') &&
      response.request().method() === 'POST',
  );
  await panel.getByRole('button', { name: 'Start', exact: true }).click();
  const response = await started;
  if (response.status() !== 201) {
    throw new Error(
      `starting a new feature answered ${response.status()}: ${await response.text()}`,
    );
  }
  await editor(page)
    .getByTestId('authoring-turn')
    .last()
    .and(page.locator('[data-kind="draft"]'))
    .waitFor(LONG);
}

/** Sends a message in the Editor and waits for Studio's answer of `kind` (`draft`, `invalid`, …). */
export async function send(page: Page, message: string, kind: string): Promise<void> {
  const panel = editor(page);
  const before = await panel.getByTestId('authoring-turn').count();
  await panel.getByLabel('Describe a change').fill(message);
  await panel.getByRole('button', { name: 'Send' }).click();
  await panel
    .getByTestId('authoring-turn')
    .nth(before + 1)
    .and(page.locator(`[data-kind="${kind}"]`))
    .waitFor(LONG);
}

/**
 * Publish in the Editor: Studio checks the draft (a tested build), the dialog says what the
 * Console's publish policy predicts (`outlook`), and Publish there asks for it.
 */
export async function publish(
  page: Page,
  version: string,
  outlook: 'permit' | 'review',
): Promise<void> {
  await editor(page).getByRole('button', { name: 'Publish', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Publish to your team?' });
  await dialog.getByText(`as version ${version}.`, { exact: false }).waitFor(LONG);
  await dialog
    .getByTestId('policy-outlook')
    .and(page.locator(`[data-outcome="${outlook}"]`))
    .waitFor();
  await shoot(page, `publish-dialog-${version}-${outlook}`);
  await dialog.getByRole('button', { name: 'Publish', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
}

/** Waits until the Editor says the draft is live for the team. */
export async function liveInEditor(page: Page): Promise<void> {
  await editorStatus(page, 'data-state', 'active', LONG);
  await page.getByTestId('draft-status').getByText('Live for your team.').waitFor(LONG);
}

/** Back to Studio's Home in the drawer. */
export async function home(page: Page): Promise<void> {
  const back = drawer(page).getByRole('button', { name: 'All customizations' });
  if ((await back.count()) > 0) await back.first().click();
  await drawer(page).getByRole('heading', { name: 'Your customizations' }).waitFor();
}

/** Uses a template from Home's "Start from a template"; Studio follows the request. */
export async function useTemplate(page: Page, name: string): Promise<void> {
  await home(page);
  const panel = drawer(page);
  await panel.getByRole('heading', { name: 'Start from a template' }).waitFor(LONG);
  await panel.getByRole('button', { name: `Use the ${name} template` }).click();
  const view = panel.getByTestId('offer-view');
  await view.getByRole('heading', { name: `${name} 1.0.0` }).waitFor(LONG);
  await shoot(page, 'template-offer');
  await view.getByRole('button', { name: 'Use this template' }).click();
}

/** A request's review page in the Console (Reviews inbox → the request). */
export async function openReview(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await page.getByRole('button', { name: /^Approve and (publish|restore)$/ }).waitFor();
}

/** Approve on a review page; returns once the page shows the answer (a toast or a refusal). */
export async function approveOnPage(page: Page): Promise<void> {
  const answered = page.waitForResponse(
    (response) => response.url().endsWith('/approval') && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: /^Approve and (publish|restore)$/ }).click();
  await answered;
}

/**
 * Turns one of the organization's own features off or on from its row on Home (ADR-0043); the
 * dialog closes once the control plane took it. The same steps as the Studio turn-off suite's,
 * which import the reference app.
 */
export async function switchFeature(
  page: Page,
  row: Locator,
  action: 'turn-off' | 'turn-on',
): Promise<void> {
  await row.getByTestId(action).click();
  const dialog = page.getByTestId(`${action}-dialog`);
  await dialog.waitFor();
  await dialog.getByTestId(`${action}-confirm`).click();
  await dialog.waitFor({ state: 'hidden', ...LONG });
}

// What a tenant admin does in Studio (`@eachform/studio`, page mode at the reference app's
// /settings/customize), as browser steps shared by the Studio suites. Selectors are the ones a
// person uses: headings, labelled controls and button names; a few `data-testid`s mark regions
// and states (the status pill carries Studio's status and the control plane's request state).
import type { Locator, Page } from 'playwright';

export const STUDIO_PAGE = '/settings/customize';
export const STUDIO_RELAY = '/api/eachform/studio';
/** Builds, approvals and the runtime take a while on a loaded machine. */
export const LONG = { timeout: 240_000 };
const CONVERSATIONS_KEY = 'eachform.studio.conversations';

/** How Studio names a feature (`equipment-management` -> `Equipment management`). */
export function featureTitle(slug: string): string {
  const words = slug.replaceAll('-', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Opens Studio's page and waits for Home. */
export async function openStudio(page: Page): Promise<void> {
  await page.goto(STUDIO_PAGE);
  await page.getByRole('heading', { name: 'Your customizations' }).waitFor();
}

/** Back to Home from any Studio screen. */
export async function goHome(page: Page): Promise<void> {
  const back = page.getByRole('button', { name: 'All customizations' });
  if ((await back.count()) > 0) await back.first().click();
  await page.getByRole('heading', { name: 'Your customizations' }).waitFor();
}

/** A feature's row under "Your customizations". */
export function customization(page: Page, feature: string): Locator {
  return page.getByTestId(`customization-${feature}`);
}

/** The Editor (conversation, preview, changes and the top bar). */
export function editor(page: Page): Locator {
  return page.getByTestId('authoring-panel');
}

/**
 * Starts a new conversation on `feature` from Home (forgetting the one Studio would resume) and
 * returns the relay's answer to the start.
 */
export async function startConversation(
  page: Page,
  feature: string,
): Promise<{ status: number; body: unknown }> {
  // Studio reads the pointers when it renders Home, so reload after forgetting them.
  await page.evaluate((key) => localStorage.removeItem(key), CONVERSATIONS_KEY);
  await openStudio(page);
  const started = page.waitForResponse(
    (response) =>
      response.url().endsWith(`${STUDIO_RELAY}/authoring/conversations`) &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: `Change ${featureTitle(feature)}`, exact: true }).click();
  const response = await started;
  return { status: response.status(), body: await response.json() };
}

/** Sends a message and waits for Studio's answer of `kind` (`clarification`, `draft`, …). */
export async function send(page: Page, message: string, kind: string): Promise<void> {
  const panel = editor(page);
  const before = await panel.getByTestId('authoring-turn').count();
  await panel.getByLabel('Describe a change').fill(message);
  await panel.getByRole('button', { name: 'Send' }).click();
  await panel
    .getByTestId('authoring-turn')
    .nth(before + 1)
    .and(page.locator(`[data-kind="${kind}"]`))
    .waitFor();
}

/** Picks one of the answers Studio offered with its last question and waits for the draft. */
export async function answer(page: Page, option: RegExp): Promise<void> {
  const panel = editor(page);
  await panel.getByTestId('authoring-turn').last().getByRole('button', { name: option }).click();
  await panel
    .getByTestId('authoring-turn')
    .last()
    .and(page.locator('[data-kind="draft"]'))
    .waitFor();
}

/** Waits until the Editor's status pill shows `value` in `attribute`. */
export async function editorStatus(
  page: Page,
  attribute: 'data-status' | 'data-state',
  value: string,
  options: { timeout?: number } = {},
): Promise<void> {
  await editor(page)
    .getByTestId('studio-status')
    .and(page.locator(`[${attribute}="${value}"]`))
    .waitFor(options);
}

/**
 * Publishes the Editor's draft: Publish checks it (a tested build), the dialog shows what the
 * checked version changes, and Publish there requests it. Waits for the provider's review.
 */
export async function publishDraft(page: Page, version: string): Promise<void> {
  await editor(page).getByRole('button', { name: 'Publish', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Publish to your team?' });
  await dialog.waitFor(LONG);
  await dialog.getByText(`as version ${version}.`, { exact: false }).waitFor();
  await dialog.getByRole('button', { name: 'Publish', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await editorStatus(page, 'data-state', 'awaiting_approval', LONG);
}

/** Opens a feature's History from Home. */
export async function openHistory(page: Page, feature: string): Promise<void> {
  await goHome(page);
  await page.getByRole('button', { name: `History of ${featureTitle(feature)}` }).click();
  await page.getByRole('heading', { name: `History of ${featureTitle(feature)}` }).waitFor();
}

/** Restores an earlier version from History; returns the dialog (for a refusal it shows). */
export async function restore(page: Page, feature: string, version: string): Promise<Locator> {
  await openHistory(page, feature);
  await page
    .getByRole('button', { name: `Restore ${version}` })
    .first()
    .click();
  const dialog = page.getByTestId('restore-dialog');
  await dialog.getByText('Your data is kept.', { exact: false }).waitFor();
  await dialog.getByRole('button', { name: `Restore ${version}` }).click();
  return dialog;
}

/** Waits until Home says the organization runs `version` (and where it came from). */
export async function runsVersion(
  page: Page,
  feature: string,
  line: RegExp,
  options: { timeout?: number } = LONG,
): Promise<void> {
  await goHome(page);
  await customization(page, feature).getByText(line).waitFor(options);
}

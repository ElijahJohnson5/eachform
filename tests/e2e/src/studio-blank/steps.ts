// What a tenant admin does in Studio to make a feature of their own or start from a template
// (ADR-0033), as browser steps: the Home prompt with "Something new", the Editor's publish dialog,
// and a template's "Use this template".
import type { Page } from 'playwright';

import { prop } from '../studio-draft-publish/stack.ts';
import { editor, editorStatus, goHome, LONG, STUDIO_RELAY } from '../studio-ui.ts';

export interface Started {
  readonly feature: string;
  readonly conversation: string;
}

/**
 * Starts something new from Home: the prompt (set to "Something new" by the "Start something new"
 * sheet when the organization has features to change) with `message`, named `name`. Waits for the first draft; returns the new
 * feature's id and the conversation.
 */
export async function startSomethingNew(
  page: Page,
  message: string,
  name: string,
): Promise<Started> {
  await goHome(page);
  // With nothing to change yet, Home's prompt already writes something new (and has no sheet).
  const sheet = page
    .getByTestId('studio-start-new')
    .getByRole('button', { name: 'Describe what you need' });
  if ((await sheet.count()) > 0) await sheet.click();
  const prompt = page.getByLabel('What should your new feature do?');
  await prompt.fill(message);
  await page.getByLabel('Called').fill(name);
  const started = page.waitForResponse(
    (response) =>
      response.url().endsWith(`${STUDIO_RELAY}/authoring/conversations`) &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  const response = await started;
  if (response.status() !== 201) {
    throw new Error(
      `starting a new feature answered ${response.status()}: ${await response.text()}`,
    );
  }
  const body: unknown = await response.json();
  await editor(page)
    .getByTestId('authoring-turn')
    .last()
    .and(page.locator('[data-kind="draft"]'))
    .waitFor(LONG);
  return {
    feature: String(prop(body, 'conversation', 'feature')),
    conversation: String(prop(body, 'conversation', 'id')),
  };
}

/**
 * Publishes the Editor's draft: Publish checks it (a tested build), the dialog says what the
 * provider's policy predicts (`outlook`) and Publish requests it.
 */
export async function publishFromEditor(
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
  await dialog.getByRole('button', { name: 'Publish', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
}

/** Waits until the Editor says the draft is live for the team. */
export async function liveInEditor(page: Page): Promise<void> {
  await editorStatus(page, 'data-state', 'active', LONG);
  await page.getByTestId('draft-status').getByText('Live for your team.').waitFor();
}

/** Opens a template from Home's "Start from a template" and uses it; Studio follows the request. */
export async function useTemplate(page: Page, name: string): Promise<void> {
  await goHome(page);
  await page.getByRole('heading', { name: 'Start from a template' }).waitFor();
  await page.getByRole('button', { name: `Use the ${name} template` }).click();
  const view = page.getByTestId('offer-view');
  await view.getByRole('heading', { name: `${name} 1.0.0` }).waitFor(LONG);
  await view.getByRole('button', { name: 'Use this template' }).click();
}

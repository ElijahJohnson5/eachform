// Screenshots for the E5-4 design review, taken only when E2E_SCREENSHOTS names a directory, and
// never failing the test: a page in light, dark and at 390px wide, or one element in light and
// dark.
import type { Locator, Page } from 'playwright';

import { editor } from '../studio-ui.ts';
import { panel, quoteForm } from './steps.ts';

const SCREENS = process.env['E2E_SCREENSHOTS'];

async function shoot(page: Page, name: string): Promise<void> {
  if (SCREENS) await page.screenshot({ path: `${SCREENS}/${name}.png`, fullPage: true });
}

/** The page in light and dark, and at 390px wide (only at a stable point: Studio relays out). */
export async function pageShots(page: Page, name: string): Promise<void> {
  if (!SCREENS) return;
  const size = page.viewportSize() ?? { width: 1280, height: 900 };
  try {
    await shoot(page, name);
    await page.emulateMedia({ colorScheme: 'dark' });
    await shoot(page, `${name}-dark`);
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await shoot(page, `${name}-390`);
  } catch (error) {
    process.stdout.write(`screenshot ${name}: ${String(error)}\n`);
  } finally {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize(size);
  }
}

/** One element in light and dark (no relayout). */
export async function elementShots(page: Page, element: Locator, name: string): Promise<void> {
  if (!SCREENS) return;
  try {
    await element.screenshot({ path: `${SCREENS}/${name}.png` });
    await page.emulateMedia({ colorScheme: 'dark' });
    await element.screenshot({ path: `${SCREENS}/${name}-dark.png` });
  } catch (error) {
    process.stdout.write(`screenshot ${name}: ${String(error)}\n`);
  } finally {
    await page.emulateMedia({ colorScheme: 'light' });
  }
}

/**
 * The rule sentence and the computed-value builder at 390px wide. Studio lays itself out again
 * for a narrow window (its panes become tabs, and open forms close), so this is the last thing
 * done in edit mode; it cancels what it opens and goes back to the page's size.
 */
export async function narrowEditShots(page: Page): Promise<void> {
  if (!SCREENS) return;
  const size = page.viewportSize() ?? { width: 1280, height: 900 };
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await editor(page).getByRole('tab', { name: 'Preview' }).click();
    await page.waitForTimeout(1000);
    if ((await panel(page).count()) === 0) await editor(page).getByTestId('authoring-edit').click();
    const form = quoteForm(page);
    await form.getByRole('button', { name: 'Rules for Reason' }).click();
    await form.getByRole('button', { name: 'Change when Reason shows' }).click();
    const sentence = form.getByRole('form', { name: 'Show “Reason” only when' });
    await sentence.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SCREENS}/studio-condition-control-390.png` });
    await sentence.getByRole('button', { name: 'Cancel' }).click();
    await form.getByRole('button', { name: 'Rules for Reason' }).click();
    await form.getByRole('button', { name: /Add a computed value/ }).click();
    const builder = form.getByRole('form', { name: /New computed value/ });
    await builder.getByRole('textbox', { name: 'Name' }).fill('Total with tax');
    await builder.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SCREENS}/studio-computed-builder-390.png` });
    await builder.getByRole('button', { name: 'Cancel' }).click();
  } catch (error) {
    process.stdout.write(`screenshot narrow edit: ${String(error)}\n`);
  } finally {
    await page.setViewportSize(size);
    await page.waitForTimeout(1000);
  }
}

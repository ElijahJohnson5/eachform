// Browser helpers for the Chromium tests (Playwright; `mise run e2e:browsers` installs it).
import type { Browser, Locator, Page } from 'playwright';
import { expect } from 'vitest';

import { e2e } from './harness.ts';

/** A fresh browser context on `base` signed in as `email`; records every request URL. */
export async function signIn(
  browser: Browser,
  email: string,
  base: string = e2e().app,
): Promise<{ page: Page; requests: string[] }> {
  const context = await browser.newContext({ baseURL: base });
  const page = await context.newPage();
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('field-service-demo');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/jobs');
  return { page, requests };
}

/** Opens a job page and waits for its sidebar slot's answer; returns the body of a 200. */
export async function openJob(page: Page, jobId: string, status = 200): Promise<unknown> {
  const slot = page.waitForResponse((r) => r.url().endsWith('/api/eachform/slots'));
  await page.goto(`/jobs/${jobId}`);
  const response = await slot;
  expect(response.status()).toBe(status);
  // Only a 200 body is read: the browser client drops the body of a failed answer unread, and
  // Playwright then never delivers it.
  return status === 200 ? response.json() : null;
}

/** The job page's sidebar, where feature panels render. */
export function sidebar(page: Page) {
  return page.getByRole('complementary', { name: 'Job information' });
}

/** The feature form whose submit button is labelled `button` (its status line is inside it). */
export function formWith(page: Page, button: string): Locator {
  return page.locator('form').filter({ has: page.getByRole('button', { name: button }) });
}

/**
 * Waits until the form submitted with `button` says "Saved.". The SDK draws the refreshed panel
 * the answer carried in the same render as that message, so the page then shows what was saved.
 * The submit route's 200 alone says nothing about the page yet: the browser still has to read,
 * check and draw the answer, which can take more than a second on a busy machine.
 */
export async function waitForSaved(page: Page, button: string): Promise<void> {
  await formWith(page, button).getByRole('status').filter({ hasText: 'Saved.' }).waitFor();
}

/**
 * Waits until the job page shows the job completed: the "Complete job" server action committed
 * and the page was drawn again (its details now list when it was completed).
 */
export async function waitForCompleted(page: Page): Promise<void> {
  await page
    .getByRole('term')
    .filter({ hasText: /^Completed$/ })
    .waitFor();
}

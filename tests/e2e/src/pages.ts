// Browser helpers for the Chromium tests (Playwright; `mise run e2e:browsers` installs it).
import type { Browser, Page } from 'playwright';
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

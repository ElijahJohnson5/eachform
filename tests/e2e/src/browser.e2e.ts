// Real-browser checks (Chromium via Playwright; `mise run e2e:browsers` installs it): the job
// page's server action is guarded (exit gate 1), tenant A sees the inspection panel rendered with
// the app's components (4), tenant B sees none and completes (3), and the browser only ever talks
// to the app's origin (6).
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { e2e, JOBS, jobStatus, USERS, useFreshData } from './harness.ts';

useFreshData();

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser.close();
});

/** A fresh browser context signed in as `email`; records every request URL. */
async function signIn(email: string): Promise<{ page: Page; requests: string[] }> {
  const context = await browser.newContext({ baseURL: e2e().app });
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

/** Opens a job page and waits until its sidebar slot has been resolved. */
async function openJob(page: Page, jobId: string): Promise<unknown> {
  const slot = page.waitForResponse((r) => r.url().endsWith('/api/adaptive/slots'));
  await page.goto(`/jobs/${jobId}`);
  const response = await slot;
  expect(response.status()).toBe(200);
  return response.json();
}

describe('tenant A in the browser', () => {
  it('shows the inspection panel and blocks "Complete job" with the reason', async () => {
    const { page, requests } = await signIn(USERS.acmeTech1.email);
    await openJob(page, JOBS.acmeCommercialHigh.id);

    const sidebar = page.getByRole('complementary', { name: 'Job information' });
    await sidebar.getByText('Installation compliance').waitFor();
    await sidebar.getByText('Evidence required').waitFor();
    await sidebar.getByText('Fewer than 3 verified photos').waitFor();
    await sidebar.getByText('Checklist not complete').waitFor();
    await sidebar.getByText('Awaiting supervisor approval').waitFor();

    await page.getByRole('button', { name: 'Complete job' }).click();
    // (Next.js also renders an empty route-announcer alert.)
    const alert = page.getByRole('alert').filter({ hasText: 'This job can’t be completed yet.' });
    await alert.waitFor();
    expect(await alert.textContent()).toContain('3 verified photos required, 2 provided');
    expect(await jobStatus(JOBS.acmeCommercialHigh.id)).toBe('in_progress');

    // Exit gate 6: every request the page made went to the app's own origin.
    const origins = new Set(requests.map((url) => new URL(url).origin));
    expect([...origins]).toEqual([e2e().app]);
    expect(requests.some((url) => url.includes(new URL(e2e().runtimeUrl).host))).toBe(false);
    await page.context().close();
  });

  it('completes through the page once all the evidence is recorded there', async () => {
    const tech = await signIn(USERS.acmeTech1.email);
    await openJob(tech.page, JOBS.acmeCommercialHigh.id);
    // Technicians can record the checklist but can't approve or verify photos.
    expect(await tech.page.getByRole('button', { name: 'Approve job' }).count()).toBe(0);
    expect(await tech.page.getByRole('button', { name: 'Verify photo' }).count()).toBe(0);
    await tech.page.getByRole('button', { name: 'Mark checklist complete' }).click();
    await tech.page.getByText(/^Complete by /).waitFor();
    await tech.page.context().close();

    const supervisor = await signIn(USERS.acmeSupervisor.email);
    await openJob(supervisor.page, JOBS.acmeCommercialHigh.id);
    // The third photo (2 of 3 are verified in the seed data).
    const photo = supervisor.page.getByRole('listitem').filter({ hasText: 'Inverter label' });
    await photo.getByRole('button', { name: 'Verify photo' }).click();
    await photo.getByText('Verified by').waitFor();
    await supervisor.page.getByRole('button', { name: 'Approve job' }).click();
    await supervisor.page.getByText(/^Approved by /).waitFor();
    // The panel reflects the new records after a reload.
    await openJob(supervisor.page, JOBS.acmeCommercialHigh.id);
    const sidebar = supervisor.page.getByRole('complementary', { name: 'Job information' });
    await sidebar.getByText('Supervisor approved').waitFor();
    await sidebar.getByText('Photos verified').waitFor();

    await supervisor.page.getByRole('button', { name: 'Complete job' }).click();
    // The button turns into "Completing…" at once; wait for the committed result.
    await expect.poll(async () => jobStatus(JOBS.acmeCommercialHigh.id)).toBe('completed');
    await supervisor.page.context().close();
  });
});

describe('tenant B in the browser', () => {
  it('shows no panel and completes the same kind of job', async () => {
    const { page } = await signIn(USERS.birchTech1.email);
    expect(await openJob(page, JOBS.birchCommercialHigh.id)).toEqual({ panels: [] });
    expect(await page.getByText('Installation compliance').count()).toBe(0);
    await page.getByRole('button', { name: 'Complete job' }).click();
    // The button turns into "Completing…" at once; wait for the committed result.
    await expect.poll(async () => jobStatus(JOBS.birchCommercialHigh.id)).toBe('completed');
    await page.context().close();
  });
});

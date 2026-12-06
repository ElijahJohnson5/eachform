// M2 slice 3: a feature built from a plan (eachform/plans/scheduled-jobs.plan.json, lowered by
// `eachform plan build` in `refapp:runtime-config`) adds a navigation entry and pages to the
// reference app with no app code of its own. Installed for tenant A only; the app's rule lets
// supervisors and admins open feature pages. Everyone else gets the app's ordinary 404, on the
// page URL and on the same-origin API alike, and the browser only ever talks to the app.
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { call, e2e, JOBS, sessionCookie, USERS, useFreshData } from './harness.ts';
import { navCount, navLink } from './main-nav.ts';
import { signIn as signInAs } from './pages.ts';

useFreshData();

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser.close();
});

const signIn = (email: string) => signInAs(browser, email);

const SCHEDULED_ACME = [
  JOBS.acmeCommercialAtThreshold,
  JOBS.acmeCommercialLow,
  JOBS.acmeStandardUnassigned,
];

/** A browser-shaped page request to the app's same-origin page route. */
async function pageRequest(cookie: string, body: unknown) {
  const base = e2e().app;
  return call('POST', '/api/eachform/pages', {
    base,
    body,
    headers: {
      cookie,
      origin: base,
      'sec-fetch-site': 'same-origin',
      'x-eachform-request': '1',
    },
  });
}

const open = (slug: string, pageContext: Record<string, string> = {}) => ({
  surface: 'custom.page',
  slug,
  pageContext,
});

/** Every request went to the app's origin; none to the runtime. */
function expectAppOnly(requests: readonly string[]): void {
  const origins = new Set(requests.map((url) => new URL(url).origin));
  expect([...origins]).toEqual([e2e().app]);
  expect(requests.some((url) => url.includes(new URL(e2e().runtimeUrl).host))).toBe(false);
}

describe('authorized members (tenant A supervisor and admin)', () => {
  it('sees the navigation entry and the page with the organization’s scheduled jobs', async () => {
    const { page, requests } = await signIn(USERS.acmeSupervisor.email);
    await (await navLink(page, { name: 'Scheduled jobs' })).click();
    await page.waitForURL('**/custom/scheduled-jobs');
    await page.getByRole('heading', { name: 'Scheduled jobs' }).waitFor();
    for (const job of SCHEDULED_ACME) {
      // oxlint-disable-next-line no-await-in-loop -- one row at a time
      await page.getByText(job.title, { exact: true }).waitFor();
    }
    // Real host data, scoped by the session: no open-but-started, completed or tenant B jobs.
    for (const job of [JOBS.acmeCommercialHigh, JOBS.acmeCompleted, JOBS.birchCommercialLow]) {
      // oxlint-disable-next-line no-await-in-loop -- see above
      expect(await page.getByText(job.title, { exact: true }).count()).toBe(0);
    }
    expectAppOnly(requests);
    await page.context().close();
  });

  it('opens the detail page for a job in the organization, and nothing for another’s', async () => {
    const { page, requests } = await signIn(USERS.acmeAdmin.email);
    const response = await page.goto(`/custom/job-summary?jobId=${JOBS.acmeCommercialHigh.id}`);
    expect(response?.status()).toBe(200);
    await page.getByRole('heading', { name: 'Job summary' }).waitFor();
    await page.getByText(JOBS.acmeCommercialHigh.id, { exact: true }).waitFor();
    // The job's status badge reads in words, like the job page's own.
    await page.getByText('In progress', { exact: true }).waitFor();
    expect(await page.getByText('in_progress', { exact: true }).count()).toBe(0);
    // The route context is a hint: jobs.get re-authorizes the job it names.
    const other = await page.goto(`/custom/job-summary?jobId=${JOBS.birchStandard.id}`);
    expect(other?.status()).toBe(404);
    expectAppOnly(requests);
    await page.context().close();
  });

  it('gets the page from the same-origin API', async () => {
    const response = await pageRequest(
      await sessionCookie(USERS.acmeSupervisor.email),
      open('scheduled-jobs'),
    );
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      page: {
        slug: 'scheduled-jobs',
        title: 'Scheduled jobs',
        panel: { feature: 'scheduled-jobs', panelId: 'scheduled-jobs' },
      },
    });
    const text = response.text;
    for (const job of SCHEDULED_ACME) expect(text).toContain(job.id);
    expect(text).not.toContain(JOBS.birchCommercialLow.id);
  });
});

describe('everyone else gets the uniform 404', () => {
  const cases = [
    ['a technician of the same organization', USERS.acmeTech1.email],
    ['a supervisor of another organization', USERS.birchSupervisor.email],
  ] as const;

  it.each(cases)('%s sees no entry, and the page URL is a 404', async (_, email) => {
    const { page, requests } = await signIn(email);
    expect(await navCount(page, { name: 'Scheduled jobs' })).toBe(0);
    const response = await page.goto('/custom/scheduled-jobs');
    expect(response?.status()).toBe(404);
    expectAppOnly(requests);
    await page.context().close();
  });

  it.each(cases)('%s gets the same 404 from the API as an unknown page', async (_, email) => {
    const cookie = await sessionCookie(email);
    const denied = await pageRequest(cookie, open('scheduled-jobs'));
    const unknown = await pageRequest(cookie, open('no-such-page'));
    expect(denied).toEqual(unknown);
    expect(denied).toMatchObject({ status: 404, body: { error: 'not_found' } });
  });

  it('is the same 404 the app gives an authorized member for an unknown page', async () => {
    const supervisor = await sessionCookie(USERS.acmeSupervisor.email);
    const technician = await sessionCookie(USERS.acmeTech1.email);
    expect(await pageRequest(technician, open('scheduled-jobs'))).toEqual(
      await pageRequest(supervisor, open('no-such-page')),
    );
    // A tenant id or actor in the body is refused, never used.
    const forged = await pageRequest(technician, {
      ...open('scheduled-jobs'),
      tenantId: 'tenant-a',
    });
    expect(forged.status).toBe(400);
  });
});

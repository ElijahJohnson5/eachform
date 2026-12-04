// Level 1 smoke: a real browser against the running host and runtime sidecar.
//   APP_ORIGIN=http://127.0.0.1:3310 RUNTIME_ORIGIN=http://127.0.0.1:7310 node smoke/smoke.ts
// Asserts that the authorized user in the granted tenant sees the panel, and that a user in
// another tenant, a user without the permission, a job of another tenant, an anonymous caller
// and a cross-origin caller do not. The browser must never contact the runtime.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';

const origin = process.env['APP_ORIGIN'] ?? 'http://127.0.0.1:3310';
const runtimeOrigin = process.env['RUNTIME_ORIGIN'] ?? 'http://127.0.0.1:7310';
const PANEL_TITLE = 'Installation compliance';
const results: { check: string; ms: number }[] = [];

async function check(name: string, run: () => Promise<void>): Promise<void> {
  const started = performance.now();
  await run();
  results.push({ check: name, ms: Math.round(performance.now() - started) });
  process.stdout.write(`ok - ${name}\n`);
}

interface SlotVisit {
  readonly page: Page;
  readonly status: number;
  readonly panels: number;
}

/** Signs in as `user`, opens a job page and waits for its slot response. */
async function visit(browser: Browser, user: string, jobId: string): Promise<SlotVisit> {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on('request', (request) => {
    assert.ok(!request.url().startsWith(runtimeOrigin), `browser contacted ${request.url()}`);
  });
  const login = await page.goto(`${origin}/login?as=${user}`);
  assert.equal(login?.status(), 200);
  const slotResponse = page.waitForResponse((r) => r.url() === `${origin}/api/eachform/slots`);
  await page.goto(`${origin}/jobs/${jobId}`);
  const response = await slotResponse;
  const body: unknown = await response.json();
  const panels =
    typeof body === 'object' && body !== null && 'panels' in body && Array.isArray(body.panels)
      ? body.panels.length
      : -1;
  return { page, status: response.status(), panels };
}

async function assertNoPanel(browser: Browser, user: string, jobId: string): Promise<void> {
  const { page, status, panels } = await visit(browser, user, jobId);
  assert.equal(status, 200);
  assert.equal(panels, 0);
  await page.getByText(`Signed in as ${user}`).waitFor();
  assert.equal(await page.getByText(PANEL_TITLE).count(), 0);
  await page.context().close();
}

async function postSlot(headers: Record<string, string>): Promise<number> {
  const response = await fetch(`${origin}/api/eachform/slots`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-eachform-request': '1', ...headers },
    body: JSON.stringify({ slot: 'job.details.sidebar', slotContext: { jobId: 'job-1' } }),
  });
  return response.status;
}

const browser = await chromium.launch();
try {
  await check('granted tenant, authorized user: panel renders', async () => {
    const { page, status, panels } = await visit(browser, 'alice', 'job-1');
    assert.equal(status, 200);
    assert.equal(panels, 1);
    await page.getByText(PANEL_TITLE).waitFor();
    await page.getByText('Over $5,000').waitFor();
    await page.getByText('scheduled').waitFor();
    await page.context().close();
  });
  await check('tenant without installation: no panel', () =>
    assertNoPanel(browser, 'bob', 'job-2'),
  );
  await check('user without jobs.read: no panel', () => assertNoPanel(browser, 'carol', 'job-1'));
  await check('job of another tenant: no panel', () => assertNoPanel(browser, 'alice', 'job-2'));
  await check('anonymous slot request: 401', async () => {
    assert.equal(await postSlot({ origin, 'sec-fetch-site': 'same-origin' }), 401);
  });
  await check('cross-origin slot request: 403', async () => {
    assert.equal(
      await postSlot({ origin: 'http://evil.test', 'sec-fetch-site': 'cross-site' }),
      403,
    );
  });
  await check('client bundle: no runtime settings, Node modules or validators', async () => {
    const bundle = await readFile(new URL('../public/client.js', import.meta.url), 'utf8');
    for (const needle of ['EACHFORM_RUNTIME', runtimeOrigin, 'Ajv']) {
      assert.ok(!bundle.includes(needle), `client bundle contains ${needle}`);
    }
    assert.doesNotMatch(bundle, /["'`]node:[a-z]/);
  });
} finally {
  await browser.close();
}
process.stdout.write(`${JSON.stringify({ smoke: 'passed', results })}\n`);

// Phase 2 exit gate (docs/plans/phase2-plan.md): the installation-compliance feature's inspection
// checklist form, against the real pieces: the runtime loaded with the pinned bundle (feature
// storage, the form, jobs.recordInspection), the built app with Postgres feature storage
// (eachform.feature_storage), and Chromium. The technician fills the form in the job sidebar; the
// SDK stores the answers and runs the host action, which writes the host's checklist record. The
// guard keeps deciding from host records only.
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { parseDocument } from '@eachform/protocol';
import { postgresStore } from '@eachform/server/storage/postgres';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getPool } from '../../../apps/reference-field-service/src/server/db/client.ts';
// The SDK's own storage layer, used directly only to plant a record no form submit wrote.
import { StorageService } from '../../../packages/server-sdk/src/storage/feature-store.ts';
import {
  actionAudit,
  call,
  checklistBy,
  completeViaRest,
  e2e,
  JOBS,
  jobStatus,
  sessionCookie,
  storedRecords,
  submitRequest,
  USERS,
  useFreshData,
} from './harness.ts';
import { openJob, sidebar, signIn as signInAs, waitForCompleted } from './pages.ts';

useFreshData();

const HIGH = JOBS.acmeCommercialHigh;
const FEATURE = 'installation-compliance';
const ITEMS = ['Panels and rails secured', 'Wiring checked', 'Labels applied'] as const;
const ALL = { panelsSecured: true, wiringChecked: true, labelsApplied: true };

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser.close();
});

const signIn = (email: string, base?: string) => signInAs(browser, email, base);
const quiet = (): void => {};

/** The `name` of the focused element. */
function focusedName(page: Page): Promise<string | null> {
  return page.locator('*:focus').getAttribute('name');
}

/** The submit answer for the next form submit the page sends. */
function nextSubmit(page: Page) {
  return page.waitForResponse((r) => r.url().endsWith('/api/eachform/submit'));
}

/** Ticks the given checklist items with the mouse and saves. */
async function saveChecklist(page: Page, items: readonly string[], notes = ''): Promise<number> {
  const panel = sidebar(page);
  for (const item of items) {
    // oxlint-disable-next-line no-await-in-loop -- one control after another, like a user
    await panel.getByLabel(item).check();
  }
  if (notes !== '') await panel.getByLabel('Notes').fill(notes);
  const answer = nextSubmit(page);
  await panel.getByRole('button', { name: 'Save inspection' }).click();
  return (await answer).status();
}

/** Completion through the REST API as tech1: the guard's first reason code, or the status. */
async function completionBlocker(): Promise<string> {
  const { status, body } = await completeViaRest(HIGH.id, USERS.acmeTech1.apiToken);
  if (status !== 422) return String(status);
  const reasons: unknown =
    typeof body === 'object' && body !== null && 'reasons' in body ? body.reasons : undefined;
  const first: unknown = Array.isArray(reasons) ? reasons[0] : undefined;
  return typeof first === 'object' && first !== null && 'code' in first ? String(first.code) : '';
}

/** Verifies the job's third photo through the app's API (2 of 3 are verified in the seed). */
async function verifyThirdPhoto(): Promise<void> {
  const verified = await call('POST', `/api/jobs/${HIGH.id}/photos/pho_acme_high_3/verify`, {
    token: USERS.acmeSupervisor.apiToken,
  });
  expect(verified.status).toBe(200);
}

describe('Phase 2 exit gate: the inspection checklist in the browser', () => {
  it('saves answers by keyboard, records the host checklist, and the guard then waits on approval only', async () => {
    await verifyThirdPhoto();
    expect(await completionBlocker()).toBe('compliance.checklist_incomplete');

    const { page, requests } = await signIn(USERS.acmeTech1.email);
    await openJob(page, HIGH.id);
    const panel = sidebar(page);
    await panel.getByText('Inspection checklist', { exact: true }).waitFor();
    // Labels name every control (getByLabel goes through <label for>); keyboard only from here.
    await panel.getByLabel(ITEMS[0]).focus();
    await page.keyboard.press('Space');
    for (let i = 1; i < ITEMS.length; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one key after another
      await page.keyboard.press('Tab');
      // oxlint-disable-next-line no-await-in-loop -- one key after another
      await page.keyboard.press('Space');
    }
    await page.keyboard.press('Tab');
    expect(await focusedName(page)).toBe('notes');
    await page.keyboard.type('Inverter label replaced');
    expect(await panel.getByLabel('Notes').getAttribute('maxlength')).toBe('300');
    const answer = nextSubmit(page);
    await page.keyboard.press('Enter'); // implicit submission from the text field
    expect((await answer).status()).toBe(200);
    await panel.getByRole('status').filter({ hasText: 'Saved.' }).waitFor();
    // The refreshed panel shows the host's record through jobs.get.
    await panel.getByText('Checklist complete').waitFor();

    // Feature storage holds the answers; the action wrote the host record and an audit row.
    expect(await storedRecords()).toEqual([
      { tenant: 'tenant-a', feature: FEATURE, collection: 'inspections', id: HIGH.id, version: 1 },
    ]);
    expect(await checklistBy(HIGH.id)).toBe(USERS.acmeTech1.id);
    expect(await actionAudit()).toMatchObject([
      {
        tenant: 'tenant-a',
        actorId: USERS.acmeTech1.id,
        action: 'jobs.recordInspection',
        outcome: 'succeeded',
        trigger: { feature: FEATURE, kind: 'form', id: 'inspection' },
      },
    ]);

    // Reload: the form starts from the stored answers; the host page shows the checklist.
    await openJob(page, HIGH.id);
    for (const item of ITEMS) {
      // oxlint-disable-next-line no-await-in-loop -- a few controls
      expect(await sidebar(page).getByLabel(item).isChecked()).toBe(true);
    }
    expect(await sidebar(page).getByLabel('Notes').inputValue()).toBe('Inverter label replaced');
    await page.getByText(/^Complete by /).waitFor();

    // Only the remaining evidence blocks now.
    expect(await completionBlocker()).toBe('compliance.supervisor_approval_missing');
    // The browser only ever talked to the app.
    expect([...new Set(requests.map((url) => new URL(url).origin))]).toEqual([e2e().app]);
    await page.context().close();
  });

  it('keeps partial answers as a draft: stored, but the checklist stays incomplete', async () => {
    await verifyThirdPhoto();
    const { page } = await signIn(USERS.acmeTech1.email);
    await openJob(page, HIGH.id);
    expect(await saveChecklist(page, [ITEMS[0], ITEMS[1]])).toBe(200);
    expect(await storedRecords()).toMatchObject([{ id: HIGH.id, version: 1 }]);
    expect(await checklistBy(HIGH.id)).toBeNull();
    await sidebar(page).getByText('Checklist not complete').waitFor();
    expect(await completionBlocker()).toBe('compliance.checklist_incomplete');
    await page.context().close();
  });

  it('a concurrent edit gets "changed elsewhere" (409) and runs nothing; Reload shows the latest answers', async () => {
    const tech = await signIn(USERS.acmeTech1.email);
    const supervisor = await signIn(USERS.acmeSupervisor.email);
    await openJob(tech.page, HIGH.id);
    await openJob(supervisor.page, HIGH.id);
    // Both see no record yet; the supervisor saves first (labels missing: a draft).
    expect(await saveChecklist(supervisor.page, [ITEMS[1]])).toBe(200);
    expect(await saveChecklist(tech.page, ITEMS, 'from the van')).toBe(409);

    const panel = sidebar(tech.page);
    const alert = panel.getByRole('alert').filter({ hasText: 'Someone else changed this record' });
    await alert.waitFor();
    // The technician's own answers are kept until they choose to reload.
    expect(await panel.getByLabel(ITEMS[0]).isChecked()).toBe(true);
    expect(await panel.getByLabel('Notes').inputValue()).toBe('from the van');
    await alert.getByRole('button', { name: 'Reload' }).click();
    // Reload may fetch the slot again: wait until the latest answers are drawn.
    await panel.getByLabel(ITEMS[0]).and(tech.page.locator(':not(:checked)')).waitFor();
    expect(await panel.getByLabel(ITEMS[1]).isChecked()).toBe(true);
    expect(await panel.getByLabel('Notes').inputValue()).toBe('');

    expect(await storedRecords()).toMatchObject([{ id: HIGH.id, version: 1 }]);
    expect((await actionAudit()).map((row) => [row.actorId, row.outcome])).toEqual([
      [USERS.acmeSupervisor.id, 'succeeded'],
    ]);
    await tech.page.context().close();
    await supervisor.page.context().close();
  });

  it('notes over 300 characters get a 422 field error on the notes field, and nothing is saved', async () => {
    const { page } = await signIn(USERS.acmeTech1.email);
    await openJob(page, HIGH.id);
    // The browser caps the field at 300 (maxlength, and the SDK checks before sending). Send 301
    // anyway, as an outdated or modified client would: the server is the one that decides. (Over
    // 500 characters the protocol itself refuses the request with a 400 before any field check.)
    await page.route('**/api/eachform/submit', async (route) => {
      const body = parseDocument('submit-request', route.request().postData() ?? '');
      if (!('values' in body)) throw new Error('expected a form submit');
      const values = { ...body.values, notes: 'x'.repeat(301) };
      await route.continue({ postData: JSON.stringify({ ...body, values }) });
    });
    expect(await saveChecklist(page, ITEMS, 'short note')).toBe(422);

    const panel = sidebar(page);
    const notes = panel.getByLabel('Notes');
    // The field error is drawn with this message.
    await panel.getByRole('alert').filter({ hasText: 'Check the highlighted fields.' }).waitFor();
    expect(await notes.getAttribute('aria-invalid')).toBe('true');
    const errorId = await notes.getAttribute('aria-describedby');
    expect(errorId).toBeTruthy();
    expect(await page.locator(`[id="${errorId}"]`).textContent()).not.toBe('');
    // Focus moves to the first invalid field.
    await expect.poll(() => focusedName(page)).toBe('notes');
    expect(await storedRecords()).toEqual([]);
    expect(await actionAudit()).toEqual([]);
    expect(await checklistBy(HIGH.id)).toBeNull();
    await page.context().close();
  });

  it('a double click sends one submit: one record write, one action run', async () => {
    const { page } = await signIn(USERS.acmeTech1.email);
    await openJob(page, HIGH.id);
    const panel = sidebar(page);
    for (const item of ITEMS) {
      // oxlint-disable-next-line no-await-in-loop -- one control after another
      await panel.getByLabel(item).check();
    }
    const submits: string[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/api/eachform/submit')) submits.push(request.url());
    });
    const answer = nextSubmit(page);
    await panel.getByRole('button', { name: 'Save inspection' }).dblclick();
    expect((await answer).status()).toBe(200);
    await panel.getByRole('status').filter({ hasText: 'Saved.' }).waitFor();
    expect(submits).toHaveLength(1);
    expect(await storedRecords()).toMatchObject([{ id: HIGH.id, version: 1 }]);
    expect((await actionAudit()).map((row) => row.outcome)).toEqual(['succeeded']);
    await page.context().close();
  });

  it('a retried submit whose answer was lost replays: one write, one action run, audited as replayed', async () => {
    const { page } = await signIn(USERS.acmeTech1.email);
    await openJob(page, HIGH.id);
    const bodies: string[] = [];
    // The first attempt reaches the app and succeeds, but its answer is lost on the way back
    // (a 503 from a proxy). The browser client retries once with the same body and key.
    await page.route('**/api/eachform/submit', async (route) => {
      bodies.push(route.request().postData() ?? '');
      if (bodies.length > 1) {
        await route.continue();
        return;
      }
      const delivered = await route.fetch();
      expect(delivered.status()).toBe(200);
      await route.fulfill({ status: 503, body: '' });
    });
    await saveChecklist(page, ITEMS);
    await sidebar(page).getByRole('status').filter({ hasText: 'Saved.' }).waitFor();

    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    const audit = await actionAudit();
    expect(audit.map((row) => row.outcome)).toEqual(['succeeded', 'replayed']);
    expect(audit[1]?.idempotencyKey).toBe(audit[0]?.idempotencyKey);
    expect(await storedRecords()).toMatchObject([{ id: HIGH.id, version: 1 }]);
    expect(await checklistBy(HIGH.id)).toBe(USERS.acmeTech1.id);
    await page.context().close();
  });

  it('completes once the supervisor verified the photos and approved, with the checklist from the form', async () => {
    const tech = await signIn(USERS.acmeTech1.email);
    await openJob(tech.page, HIGH.id);
    expect(await saveChecklist(tech.page, ITEMS)).toBe(200);
    await tech.page.context().close();

    const supervisor = await signIn(USERS.acmeSupervisor.email);
    await openJob(supervisor.page, HIGH.id);
    const photo = supervisor.page.getByRole('listitem').filter({ hasText: 'Inverter label' });
    await photo.getByRole('button', { name: 'Verify photo' }).click();
    await photo.getByText('Verified by').waitFor();
    await supervisor.page.getByRole('button', { name: 'Approve job' }).click();
    await supervisor.page.getByText(/^Approved by /).waitFor();
    await supervisor.page.getByRole('button', { name: 'Complete job' }).click();
    await waitForCompleted(supervisor.page);
    expect(await jobStatus(HIGH.id)).toBe('completed');
    await supervisor.page.context().close();
  });
});

describe('Phase 2 exit gate: authority stays with the host', () => {
  it('stored answers alone never let the guard allow: only the host record counts', async () => {
    // Plant a record with every answer `true` that no successful action accompanied (as if the
    // action had failed after the write, or a feature stored answers some other way).
    const storage = parseDocument(
      'feature-storage',
      await readFile(
        new URL('../../../examples/features/installation-compliance/storage.json', import.meta.url),
      ),
    );
    const service = new StorageService({
      adapter: postgresStore({ pool: getPool(), schema: 'eachform' }),
      scope: { appId: 'fieldservice', environment: 'development' },
      logger: { debug: quiet, info: quiet, warn: quiet, error: quiet },
    });
    await service
      .featureStore(
        { tenantId: 'tenant-a', actor: { id: USERS.acmeTech1.id, roles: ['technician'] } },
        { id: FEATURE, storage },
      )
      .collection('inspections')
      .create(HIGH.id, ALL);

    // Everything else the rule needs is in place.
    await verifyThirdPhoto();
    const approved = await call('POST', `/api/jobs/${HIGH.id}/approval`, {
      token: USERS.acmeSupervisor.apiToken,
    });
    expect(approved.status).toBe(200);

    const { page } = await signIn(USERS.acmeSupervisor.email);
    await openJob(page, HIGH.id);
    // The panel shows the stored answers, and the host's own status next to them.
    for (const item of ITEMS) {
      // oxlint-disable-next-line no-await-in-loop -- a few controls
      expect(await sidebar(page).getByLabel(item).isChecked()).toBe(true);
    }
    await sidebar(page).getByText('Checklist not complete').waitFor();
    await page.getByRole('button', { name: 'Complete job' }).click();
    const alert = page.getByRole('alert').filter({ hasText: 'This job can’t be completed yet.' });
    await alert.waitFor();
    expect(await alert.textContent()).toContain('installation checklist must be complete');
    expect(await jobStatus(HIGH.id)).toBe('in_progress');
    expect(await checklistBy(HIGH.id)).toBeNull();
    await page.context().close();
  });

  it('another technician of the tenant gets no panel and cannot write', async () => {
    const { page } = await signIn(USERS.acmeTech2.email);
    const response = await page.goto(`/jobs/${HIGH.id}`);
    expect(response?.status()).toBe(404);
    expect(await page.getByText('Inspection checklist', { exact: true }).count()).toBe(0);
    await page.context().close();

    const forged = await submitRequest(await sessionCookie(USERS.acmeTech2.email), {
      slot: 'job.details.sidebar',
      slotContext: { jobId: HIGH.id },
      feature: FEATURE,
      panelId: 'inspection-panel',
      formId: 'inspection',
      values: { ...ALL, notes: '' },
      expectedVersion: null,
      idempotencyKey: randomBytes(16).toString('hex'),
    });
    expect(forged.status).toBe(404);
    expect(await storedRecords()).toEqual([]);
    expect(await actionAudit()).toEqual([]);
    expect(await checklistBy(HIGH.id)).toBeNull();
  });

  it('tenant B: no panel, no writes, and its completions are unaffected', async () => {
    const birchJob = JOBS.birchCommercialHigh.id;
    const { page } = await signIn(USERS.birchTech1.email);
    expect(await openJob(page, birchJob)).toEqual({ panels: [] });
    expect(await page.getByText('Inspection checklist', { exact: true }).count()).toBe(0);
    await page.context().close();

    const cookie = await sessionCookie(USERS.birchTech1.email);
    for (const jobId of [birchJob, HIGH.id]) {
      // oxlint-disable-next-line no-await-in-loop -- sequential on purpose
      const forged = await submitRequest(cookie, {
        slot: 'job.details.sidebar',
        slotContext: { jobId },
        feature: FEATURE,
        panelId: 'inspection-panel',
        formId: 'inspection',
        values: { ...ALL, notes: '' },
        expectedVersion: null,
        idempotencyKey: randomBytes(16).toString('hex'),
      });
      expect(forged.status).toBe(404);
    }
    expect(await storedRecords()).toEqual([]);
    expect(await actionAudit()).toEqual([]);
    expect((await completeViaRest(birchJob, USERS.birchTech1.apiToken)).status).toBe(200);
    expect(await jobStatus(birchJob)).toBe('completed');
  });

  it('runtime down: no panel, no submit, and completion fails closed', async () => {
    const down = e2e().downApp;
    const { page } = await signIn(USERS.acmeTech1.email, down);
    await openJob(page, HIGH.id, 503);
    // The host page works; the feature panel is simply absent.
    await page.getByRole('heading', { name: HIGH.title }).waitFor({ timeout: 10_000 });
    expect(await page.getByText('Inspection checklist', { exact: true }).count()).toBe(0);
    await page.getByRole('button', { name: 'Complete job' }).click();
    await page
      .getByRole('alert')
      .filter({ hasText: 'could not be checked' })
      .waitFor({ timeout: 10_000 });
    expect(await jobStatus(HIGH.id)).toBe('in_progress');
    await page.context().close();

    const submit = await submitRequest(
      await sessionCookie(USERS.acmeTech1.email),
      {
        slot: 'job.details.sidebar',
        slotContext: { jobId: HIGH.id },
        feature: FEATURE,
        panelId: 'inspection-panel',
        formId: 'inspection',
        values: { ...ALL, notes: '' },
        expectedVersion: null,
        idempotencyKey: randomBytes(16).toString('hex'),
      },
      { base: down },
    );
    expect(submit.status).toBe(503);
    expect(await storedRecords()).toEqual([]);
    expect(await checklistBy(HIGH.id)).toBeNull();
  });
});

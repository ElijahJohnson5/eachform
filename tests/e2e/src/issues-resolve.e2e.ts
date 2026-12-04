// M3 slice 2 (ADR-0018), local stack: a supervisor resolves a customer issue on a completed job
// with an internal note, in the browser, through the Customer Issue Tracking plan's `resolve`
// action view: a transition of the issue's status, then the app's `jobs.addInternalNote` action.
// The ordinary status edit (`update`) stays refused on a completed job; a second resolve is an
// invalid transition and adds no note. The managed suite (issues-managed/) covers the rest.
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { e2e, JOBS, sessionCookie, storedRecords, USERS, useFreshData } from './harness.ts';
import {
  changeStatus,
  completeJob,
  evidence,
  issueAt,
  logIssue,
  notesOf,
  resolveIssue,
} from './issue-resolution.ts';
import { signIn, waitForSaved } from './pages.ts';

useFreshData();

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser.close();
});

const JOB = JOBS.acmeCommercialHigh;

describe('resolving an issue on a completed job with an internal note', () => {
  it('resolves once in the browser, writes one note, and keeps update refused', async () => {
    const base = e2e().app;
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    const issue = await logIssue(base, cookie, JOB.id, 'Invoice sent twice');
    await completeJob(JOB.id);
    // The ordinary status edit stays refused once the job is completed.
    expect((await changeStatus(base, cookie, issue.id, 'resolved', issue.version)).status).toBe(
      403,
    );

    const { page } = await signIn(browser, USERS.acmeSupervisor.email);
    await page.goto(`/custom/issue-status?recordId=${issue.id}`);
    await page.getByLabel('Internal note').fill('Refunded the duplicate invoice');
    const submitted = page.waitForResponse((r) => r.url().endsWith('/api/eachform/page-submit'));
    await page.getByRole('button', { name: 'Resolve issue' }).click();
    const answer = await submitted;
    expect(answer.status()).toBe(200);
    expect(await answer.json()).toMatchObject({
      steps: [
        { id: 'resolve', kind: 'transition', state: 'succeeded' },
        { id: 'note', kind: 'action', state: 'succeeded' },
      ],
    });
    // The refreshed panel of the answer shows the new status (drawn with the form's "Saved.").
    await waitForSaved(page, 'Resolve issue');
    expect(await page.getByLabel('Status').inputValue()).toBe('resolved');
    await page.context().close();

    expect(await issueAt(base, cookie, issue.id)).toMatchObject({
      version: issue.version + 1,
      body: { status: 'resolved' },
    });
    expect(await notesOf(JOB.id)).toEqual([
      expect.objectContaining({
        body: 'Refunded the duplicate invoice',
        authorId: USERS.acmeSupervisor.id,
      }),
    ]);

    // Resolving again: no longer in an allowed from-state; nothing changes, no second note.
    const again = await resolveIssue(base, cookie, issue.id, 'Again', issue.version + 1);
    evidence('resolve an already resolved issue', again.body);
    expect(again).toMatchObject({ status: 409, body: { code: 'transition_not_allowed' } });
    expect(await notesOf(JOB.id)).toHaveLength(1);
    expect(await storedRecords()).toEqual([
      expect.objectContaining({ id: issue.id, version: issue.version + 1 }),
    ]);
  });
});

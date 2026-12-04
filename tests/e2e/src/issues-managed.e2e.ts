// M3 slice 2 (ADR-0018), managed stack: Customer Issue Tracking 1.1.0 adds a `resolve` action
// view, a reusable typed action sequence: a transition of the issue's status (open or in progress
// to resolved, nothing else changes, compare-and-set), then the app's `jobs.addInternalNote`
// action with its input bound from the record and the form. The plan is published through the
// slice 1 path (plan build → push → build → approve → install with grants, now including the
// `transition` operation), next to Equipment Management, on a stack without guard
// infrastructure (no kill-switch file, no installation index; neither feature has a guard).
//
// Scenarios: success on a completed job with the note written once (here, in the browser);
// refusals (refusals.ts); invalid transitions (transitions.ts); partial failure and retry, and an
// unknown outcome (retries.ts). Failures are injected in the app's database (a temporary
// constraint, a held table lock), never through host test hooks. Everything is real:
// management, the build worker, the runtime in managed mode, the built reference app, Postgres,
// S3 and Chromium.
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { actionAudit, JOBS, sessionCookie, USERS } from './harness.ts';
import { completeJob, evidence, issueAt, logIssue, notesOf } from './issue-resolution.ts';
import { registerRefusals } from './issues-managed/refusals.ts';
import { registerRetries } from './issues-managed/retries.ts';
import {
  activateContract,
  cached,
  eventually,
  install,
  ISSUE_GRANTS,
  ISSUE_OPERATIONS,
  nextGeneration,
  prop,
  publishPlan,
  stack,
  startStack,
  stopStack,
} from './issues-managed/stack.ts';
import type { Published } from './issues-managed/stack.ts';
import { registerTransitions } from './issues-managed/transitions.ts';
import { signIn, waitForSaved } from './pages.ts';

let browser: Browser;

beforeAll(async () => {
  await startStack();
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
});

describe('M3 slice 2: resolving an issue with an internal note, managed', () => {
  let issues: Published;
  let equipment: Published;

  it('publishes the plan with its action view and installs it with the transition operation', async () => {
    const contractOnly = await activateContract();
    issues = await publishPlan('customer-issue-tracking');
    equipment = await publishPlan('equipment-management');
    expect(issues.descriptor).toMatchObject({
      artifactDigest: issues.artifact,
      manifestDigest: issues.planManifest,
    });

    const installed = await install('tenant-a', issues, ISSUE_GRANTS, ISSUE_OPERATIONS);
    expect(installed).toMatchObject({
      artifact: issues.artifact,
      version: '1.1.0',
      grants: ['jobs.notes.write', 'jobs.read'],
      collectionOperations: { issues: ['create', 'list', 'read', 'transition', 'update'] },
      state: 'enabled',
    });
    await install('tenant-b', issues, ISSUE_GRANTS, ISSUE_OPERATIONS);
    await install('tenant-a', equipment, ['jobs.read'], 'equipment=create,list,read,update');
    // The runtime may activate intermediate generations; wait for the one with all three.
    await nextGeneration(contractOnly);
    const sync = await eventually('a generation with the three installations', async () => {
      const active = prop(cached('state.json'), 'active');
      const value = cached(`generations/${String(active)}/sync.json`);
      const list = prop(value, 'snapshot', 'payload', 'installations');
      return Array.isArray(list) && list.length === 3 ? { active, value } : undefined;
    });
    expect(prop(sync.value, 'snapshot', 'payload', 'installations')).toContainEqual({
      tenant: 'tenant-a',
      feature: 'customer-issue-tracking',
      artifact: issues.artifact,
      grants: ['jobs.notes.write', 'jobs.read'],
      collections: ['issues'],
      collectionOperations: { issues: ['create', 'list', 'read', 'transition', 'update'] },
    });
    expect(prop(sync.value, 'index', 'payload', 'tenants')).toEqual({});
    const chain = {
      planManifest: issues.planManifest,
      revision: issues.revision,
      build: issues.buildId,
      artifact: issues.artifact,
      generation: sync.active,
      equipment: { planManifest: equipment.planManifest, artifact: equipment.artifact },
    };
    process.stdout.write(`M3 slice 2 digest chain: ${JSON.stringify(chain)}\n`);
  });

  it('a supervisor resolves an issue on a completed job in the browser; one note, one transition', async () => {
    const job = JOBS.acmeCommercialHigh;
    const base = stack().appUrl;
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    const issue = await logIssue(base, cookie, job.id, 'Charged for a second visit');
    await completeJob(job.id);

    const { page, requests } = await signIn(browser, USERS.acmeSupervisor.email, base);
    await page.goto(`/custom/issue-status?recordId=${issue.id}`);
    await page.getByLabel('Internal note').fill('Second visit refunded; customer informed');
    const submitted = page.waitForResponse((r) => r.url().endsWith('/api/eachform/page-submit'));
    await page.getByRole('button', { name: 'Resolve issue' }).click();
    const answer = await submitted;
    const body: unknown = await answer.json();
    evidence('resolve on a completed job', body);
    expect(answer.status()).toBe(200);
    expect(body).toMatchObject({
      steps: [
        { id: 'resolve', kind: 'transition', state: 'succeeded' },
        { id: 'note', kind: 'action', state: 'succeeded' },
      ],
    });
    // The refreshed panel of the answer shows the new status (drawn with the form's "Saved.").
    await waitForSaved(page, 'Resolve issue');
    expect(await page.getByLabel('Status').inputValue()).toBe('resolved');
    const origins = new Set(requests.map((url) => new URL(url).origin));
    expect([...origins]).toEqual([base]);
    await page.context().close();

    // Only the status moved, once; the note was written once, by the supervisor, and audited.
    const after = await issueAt(base, cookie, issue.id);
    expect(after?.version).toBe(issue.version + 1);
    expect(after?.body).toEqual({
      jobId: job.id,
      summary: 'Charged for a second visit',
      details: '',
      category: 'billing',
      severity: 'medium',
      status: 'resolved',
    });
    expect(await notesOf(job.id)).toEqual([
      expect.objectContaining({
        body: 'Second visit refunded; customer informed',
        authorId: USERS.acmeSupervisor.id,
      }),
    ]);
    expect(
      (await actionAudit()).filter((event) => event.action === 'jobs.addInternalNote'),
    ).toEqual([
      expect.objectContaining({
        tenant: 'tenant-a',
        actorId: USERS.acmeSupervisor.id,
        outcome: 'succeeded',
      }),
    ]);
  });

  registerRefusals();
  registerTransitions();
  registerRetries();
});

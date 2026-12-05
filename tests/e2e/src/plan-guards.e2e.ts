// M3 slice 5 (ADR-0022): the Installation Compliance completion guard built from a FeaturePlan,
// published through the control plane and rolled out with slice 4's coordinated activation
// (ADR-0021) across two runtime instances. The plan is built with the real CLI; the build worker
// compiles the generated source (the guest SDK's generic rule evaluator with the plan's rules as
// data) in its isolated container and runs the provider's acceptance cases on the module.
//
// Rules: P5 is the Installation Compliance plan (supervisor approval above $5,000, 2.0.0); P2 is
// the same feature refined to $2,500 (2.1.0). P5 goes live first; P2 is the refinement that a held
// runtime blocks; while P2 is live, management goes down and tenant A is suspended; then the
// installation rolls back to P5 (the earlier rule) at a higher generation. The scenarios share one
// control plane and run in order.
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FENCE_DETAIL } from '../../../apps/reference-field-service/src/server/eachform/fence-detail.ts';
import { stack, startStack, stopStack } from './guard-rollout/stack.ts';
import {
  APP_ENV,
  batch,
  claimsOf,
  eachform,
  enforcement,
  eventually,
  FEATURE,
  health,
  jobsOn,
  PHOTOS,
  prop,
  receipts,
  rollout,
  served,
  sleep,
} from './guard-rollout/steps.ts';
import {
  addChecklist,
  addVerifiedPhotos,
  call,
  cloneJob,
  completeViaRest,
  JOBS,
  jobStatus,
  TENANTS,
  USERS,
} from './harness.ts';
import { REPO } from './managed/stack.ts';
import { openJob, signIn, waitForCompleted } from './pages.ts';
import { buildPlan, publishPlan, type PublishedPlan } from './plan-guards/steps.ts';

/** $3,000 commercial jobs with photos and a checklist, no approval (tech1's). */
const OK_A = jobsOn('a', 'job_pg_ok', 5);
const OK_B = jobsOn('b', 'job_pg_ok', 3);
/** The approval boundary, with evidence and without an approval, on both members. */
const AT = {
  below: jobsOn('a', 'job_pg_499999', 1)[0] ?? '',
  exact: jobsOn('b', 'job_pg_500000', 1)[0] ?? '',
  above: jobsOn('a', 'job_pg_500001', 1)[0] ?? '',
};
/** Over $5,000, approved by a supervisor, but without photos or a checklist. */
const APPROVED_BARE = jobsOn('b', 'job_pg_approved_bare', 1)[0] ?? '';
const NO_EVIDENCE = jobsOn('a', 'job_pg_bare', 1)[0] ?? '';
const BIRCH = ['job_pg_birch_1', 'job_pg_birch_2'];
const TECH1 = USERS.acmeTech1;
const APPROVAL_5000 = 'supervisor approval required for commercial jobs over $5,000';
const APPROVAL_2500 = 'supervisor approval required for commercial jobs over $2,500';

let browser: Browser;
let p5: PublishedPlan | undefined;
let p2: PublishedPlan | undefined;
const generations: Record<string, number> = {};
const refusals: Record<string, string> = {};

const rest = (jobId: string, token: string = TECH1.apiToken) =>
  completeViaRest(jobId, token, stack().managed.appUrl);
const message = (body: unknown) => String(prop(body, 'message'));
const generationOf = async (url: string) => Number((await health(url)).generation);
const approve = (jobId: string) =>
  call('POST', `/api/jobs/${jobId}/approval`, {
    token: USERS.acmeSupervisor.apiToken,
    base: stack().managed.appUrl,
  });

async function step(command: string, ...args: string[]): Promise<string> {
  const result = await rollout(command, ...args);
  if (result.code !== 0) {
    throw new Error(
      `guard-rollout ${command} exited ${result.code}:\n${result.stdout}${result.stderr}`,
    );
  }
  return result.stdout;
}

async function refused(command: string, ...args: string[]): Promise<string> {
  const result = await rollout(command, ...args);
  expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
  return result.stdout;
}

/** Completes a job on its page as tech1; the alert text, or 'completed'. */
async function completeInUi(jobId: string): Promise<string> {
  const { page } = await signIn(browser, TECH1.email, stack().managed.appUrl);
  try {
    await openJob(page, jobId);
    await page.getByRole('button', { name: 'Complete job' }).click();
    const alert = page
      .getByRole('alert')
      .filter({ hasText: /\(reference [0-9a-f]{32}\)|can’t be completed/ });
    return await Promise.race([
      waitForCompleted(page).then(() => 'completed'),
      alert.waitFor().then(async () => (await alert.textContent()) ?? ''),
    ]);
  } finally {
    await page.context().close();
  }
}

/** `install tenant-a installation-compliance --artifact <digest>`: a guard needs no grant. */
const install = (artifact: string) =>
  eachform('publisher', 'install', 'tenant-a', FEATURE, ...APP_ENV, '--artifact', artifact);

/** A tenant A commercial job at `valueCents` with 3 verified photos and a checklist. */
async function withEvidence(id: string, valueCents: number): Promise<void> {
  await cloneJob(JOBS.acmeCommercialHigh.id, id, valueCents);
  await addVerifiedPhotos(id, TENANTS.acme.id, 3, USERS.acmeSupervisor.id);
  await addChecklist(id, TENANTS.acme.id, TECH1.id);
}

/** The digests a scenario recorded for a plan. */
const digests = (p: PublishedPlan | undefined) =>
  p && {
    plan: p.plan,
    rules: p.rules,
    source: p.source,
    manifest: p.manifest,
    artifact: p.artifact,
  };

beforeAll(async () => {
  await startStack({
    state: `${REPO}target/e2e-managed-plan-guards`,
    database: 'eachform_control_e2e_plan_guards',
    keyId: 'm3-plan-guards-1',
  });
  for (const id of [...OK_A, ...OK_B]) {
    // oxlint-disable-next-line no-await-in-loop -- a handful of rows
    await withEvidence(id, 300_000);
  }
  await withEvidence(AT.below, 499_999);
  await withEvidence(AT.exact, 500_000);
  await withEvidence(AT.above, 500_001);
  await cloneJob(JOBS.acmeCommercialHigh.id, APPROVED_BARE, 500_001);
  await cloneJob(JOBS.acmeCommercialHigh.id, NO_EVIDENCE, 300_000);
  for (const id of BIRCH) {
    // oxlint-disable-next-line no-await-in-loop -- two rows
    await cloneJob(JOBS.birchCommercialHigh.id, id, 750_000);
  }
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
  process.stdout.write(
    `\nM3 slice 5 generations: ${JSON.stringify(generations)}\nP5: ${JSON.stringify(digests(p5))}\nP2: ${JSON.stringify(digests(p2))}\nrefusals: ${JSON.stringify(refusals, null, 2)}\n`,
  );
});

describe('M3 slice 5: a plan-built completion guard across two runtimes', () => {
  it('a: plan → build → approve → stage → install → attest → activate; REST at the boundary, UI and batch', async () => {
    const s = stack();
    const contract = `${REPO}apps/reference-field-service/eachform/contracts/fieldservice.contract.json`;
    const registered = await eachform('engineer', 'contracts', 'push', contract, ...APP_ENV);
    await eachform('publisher', 'contracts', 'activate', String(registered['digest']), ...APP_ENV);
    const g0 = Math.min(await served(s.runtimeAUrl, 1), await served(s.runtimeBUrl, 1));

    p5 = await publishPlan(
      await buildPlan('installation-compliance', `${s.managed.config.dir}/p5`),
      5000,
    );
    // What the provider reviewed: compiled in the container, every acceptance case passed on the
    // module, reproducibly; the descriptor names the plan build's source.
    expect(prop(p5.report, 'stages')).toEqual([
      expect.objectContaining({ name: 'validate', outcome: 'succeeded' }),
      expect.objectContaining({ name: 'compile', outcome: 'succeeded' }),
      expect.objectContaining({ name: 'test', outcome: 'succeeded' }),
    ]);
    const tests = prop(p5.report, 'tests');
    expect(Array.isArray(tests) && tests.length).toBe(30);
    expect(Array.isArray(tests) && tests.every((t) => prop(t, 'outcome') === 'passed')).toBe(true);

    generations['p5'] = g0 + 1;
    await step('stage', '--generation', String(g0 + 1), '--guard', `${FEATURE}=${p5.artifact}`);
    const staging = await rest(OK_A[0] ?? '');
    expect([staging.status, message(staging.body)]).toEqual([503, FENCE_DETAIL.staging]);
    await install(p5.artifact);
    await served(s.runtimeAUrl, g0 + 1);
    await served(s.runtimeBUrl, g0 + 1);
    await step('attest');
    expect(await step('activate')).toContain(`activated generation ${g0 + 1}`);
    const status: unknown = JSON.parse(await step('status'));
    const readiness = prop(status, 'readiness');
    for (const row of Array.isArray(readiness) ? readiness : []) {
      expect(claimsOf(String(prop(row, 'attestation')))['guards']).toEqual([
        { feature: FEATURE, artifact: p5.artifact },
      ]);
    }

    // The approval boundary through the REST API: evidence always, approval only above $5,000.
    expect((await rest(AT.below)).status).toBe(200);
    expect((await rest(AT.exact)).status).toBe(200);
    const above = await rest(AT.above);
    expect([above.status, prop(above.body, 'error')]).toEqual([422, 'completion_blocked']);
    expect(JSON.stringify(above.body)).toContain(APPROVAL_5000);
    refusals['above $5,000 without approval'] = message(above.body);
    // Approval and evidence are independent: approval without evidence is still denied...
    expect((await approve(APPROVED_BARE)).status).toBe(200);
    const bare = await rest(APPROVED_BARE);
    expect(bare.status).toBe(422);
    expect(JSON.stringify(bare.body)).toContain(PHOTOS.r1);
    // ...and evidence with approval completes.
    expect((await approve(AT.above)).status).toBe(200);
    expect((await rest(AT.above)).status).toBe(200);
    // The same text as the hand-written guard's (R1) for a job without photos.
    const denied = await rest(NO_EVIDENCE);
    expect(denied.status).toBe(422);
    expect(JSON.stringify(denied.body)).toContain(PHOTOS.r1);
    refusals['no evidence'] = message(denied.body);

    // REST (a), the page's server action (b) and batch (a and b) share the barrier.
    expect((await rest(OK_A[0] ?? '')).status).toBe(200);
    expect(await completeInUi(OK_B[0] ?? '')).toBe('completed');
    const run = await batch(
      '--tenant',
      'tenant-a',
      '--user',
      TECH1.email,
      OK_A[1] ?? '',
      OK_B[1] ?? '',
    );
    expect([run.code, run.stdout]).toEqual([0, expect.stringContaining('2 completed, 0 failed')]);
    expect((await rest(BIRCH[0] ?? '', USERS.birchTech1.apiToken)).status).toBe(200);

    const rows = await receipts();
    expect(rows).toHaveLength(7);
    expect(new Set(rows.map((r) => r.guardSet)).size).toBe(1);
    expect(rows.every((r) => r.generation === g0 + 1)).toBe(true);
    expect(await jobStatus(NO_EVIDENCE)).toBe('in_progress');
  });

  it('b: the refined plan ($2,500): a held runtime blocks it, then it goes live', async () => {
    const s = stack();
    p2 = await publishPlan(
      await buildPlan('installation-compliance-2500', `${s.managed.config.dir}/p2`),
      2500,
    );
    expect(p2.artifact).not.toBe(p5?.artifact);
    const g1 = await generationOf(s.runtimeAUrl);
    const g2 = g1 + 1;
    generations['p2'] = g2;
    s.proxyB.mode = 'hold';
    await step('stage', '--generation', String(g2), '--guard', `${FEATURE}=${p2.artifact}`);
    await install(p2.artifact);
    await served(s.runtimeAUrl, g2);
    await sleep(3000);
    expect(await generationOf(s.runtimeBUrl)).toBe(g1);
    const stale = await refused('attest');
    expect(stale).toContain(`b: refused: generation ${g1} is older than the required ${g2}`);
    refusals['stale runtime'] = stale.trim();
    const blocked = await refused('activate');
    expect(blocked).toContain(
      `activation of generation ${g2} refused: b has not attested readiness`,
    );
    refusals['blocked rollout'] = blocked.trim();
    expect((await rest(OK_A[2] ?? '')).status).toBe(503);

    s.proxyB.mode = 'pass';
    await served(s.runtimeBUrl, g2);
    await step('attest');
    expect(await step('activate')).toContain(`activated generation ${g2}`);

    // A $3,000 job now needs an approving supervisor.
    const needsApproval = await rest(OK_A[2] ?? '');
    expect(needsApproval.status).toBe(422);
    expect(JSON.stringify(needsApproval.body)).toContain(APPROVAL_2500);
    refusals['$3,000 under the refined rule'] = message(needsApproval.body);
    expect(await completeInUi(OK_B[2] ?? '')).toContain(APPROVAL_2500);
    expect((await approve(OK_A[2] ?? '')).status).toBe(200);
    expect((await rest(OK_A[2] ?? '')).status).toBe(200);
    expect((await receipts()).at(-1)).toMatchObject({ jobId: OK_A[2], generation: g2 });
  });

  it('c: management down: the kill switch and suspension block tenant A; tenant B goes on', async () => {
    const s = stack();
    await s.managed.stopManagement();
    s.writePolicies({
      protocol: 1,
      deny: [
        { feature: FEATURE, tenant: 'tenant-a', hook: 'job.beforeComplete', reason: 'incident 7' },
      ],
    });
    expect(await step('suspend', '--reason', 'incident 7: refined threshold misfires')).toContain(
      'suspended: incident 7: refined threshold misfires',
    );
    const before = (await receipts()).length;
    const viaRest = await rest(OK_A[3] ?? '');
    expect([viaRest.status, message(viaRest.body)]).toEqual([503, FENCE_DETAIL.suspended]);
    refusals['suspended'] = message(viaRest.body);
    expect(await completeInUi(OK_B[2] ?? '')).toContain(FENCE_DETAIL.suspended);
    const run = await batch('--tenant', 'tenant-a', '--user', TECH1.email, OK_A[4] ?? '');
    expect([run.code, run.stdout]).toEqual([1, expect.stringContaining(FENCE_DETAIL.suspended)]);
    const killed = await eventually('both runtimes apply the deny', async () => {
      const out = (await rollout('attest')).stdout;
      return out.includes('a: refused: the kill switch denies') &&
        out.includes('b: refused: the kill switch denies')
        ? out
        : undefined;
    });
    refusals['kill switch'] = killed.trim();
    expect((await rest(BIRCH[1] ?? '', USERS.birchTech1.apiToken)).status).toBe(200);
    expect((await receipts()).length).toBe(before);
    expect(await enforcement()).toMatchObject({ state: 'suspended' });
  });

  it('d: rollback to the $5,000 plan at a higher generation; a $3,000 job completes again', async () => {
    const s = stack();
    if (!p5 || !p2) throw new Error('earlier scenarios did not publish both plans');
    await s.managed.startManagement();
    const g3 = (generations['p2'] ?? 0) + 1;
    generations['rollback'] = g3;
    await step('stage', '--generation', String(g3), '--guard', `${FEATURE}=${p5.artifact}`);
    const rolledBack = await eachform(
      'publisher',
      'rollback',
      'tenant-a',
      FEATURE,
      ...APP_ENV,
      '--reason',
      'slice 5: back to the $5,000 rule',
    );
    expect(rolledBack).toMatchObject({ artifact: p5.artifact, previousArtifact: p2.artifact });
    await served(s.runtimeAUrl, g3);
    await served(s.runtimeBUrl, g3);
    expect(await refused('attest')).toContain('the kill switch denies the hook on this member');
    s.writePolicies();
    await eventually('both runtimes lift the deny', async () =>
      (await rollout('attest')).code === 0 ? true : undefined,
    );
    expect(await step('activate')).toContain(`activated generation ${g3}`);
    const state = await enforcement();
    expect(state).toMatchObject({ state: 'open', generation: g3 });
    expect(state?.guardSet).toBe((await receipts())[0]?.guardSet);

    // The earlier rule: no approval needed at $3,000, on both members.
    expect((await rest(OK_A[3] ?? '')).status).toBe(200);
    expect(await completeInUi(OK_B[2] ?? '')).toBe('completed');
    expect((await receipts()).at(-1)).toMatchObject({ jobId: OK_B[2], generation: g3 });

    // A receipt from the refined rule's generation cannot authorize a completion any more.
    const old = (await receipts()).find((r) => r.generation === generations['p2']);
    if (!old) throw new Error('no receipt of the refined rule');
    const stale = await rollout(
      'check-receipt',
      '--member',
      old.member,
      '--receipt',
      old.receipt,
      '--request',
      String(claimsOf(old.receipt)['request']),
      '--trace',
      old.traceId,
    );
    expect([stale.code, stale.stdout.trim()]).toEqual([
      1,
      `refused: generation ${old.generation} is older than the required ${g3}`,
    ]);
    refusals['stale receipt'] = stale.stdout.trim();
  });
});

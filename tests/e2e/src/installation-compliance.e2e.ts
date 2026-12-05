// Pre-M5 Installation Compliance (ADR-0026): one plan with an outstanding-inspections page, a
// checklist workflow and the $5,000 completion guard, built with the real CLI into ONE artifact,
// gated on the provider's own evidence, published through Studio and rolled out with slice 4's
// coordinated activation (ADR-0021) across two runtime instances.
//
// a: the evidence gate. A build that ran no provider suite, a build whose suite failed, and
//    another artifact's evidence are refused at approval, with the reason; Studio says so.
// b: C5 (3.0.0) is published through Studio with its passing evidence. A held runtime blocks the
//    rollout, and Studio shows the revision blocked, not active, until the app enforces it.
// c: the pages, the checklist workflow and the completion API at 499,999 / 500,000 / 500,001
//    cents; standard jobs and the other tenant are not checked.
// d: the refined rule C2 (3.1.0, $2,500) goes live; tenant A restores C5 in Studio, at a higher
//    generation, without new evidence (approved revisions are never re-evaluated).
//
// The environment runs the Open publish policy (ADR-0027) throughout: a guard is still reviewed by
// a provider with passing evidence, and a restore of one waits for a provider too.
//
// Everything is real: management, the build worker (Docker), two managed runtimes (b behind a
// proxy that can hold it on its generation), the built reference app with its Studio relay and
// guard fleet, its operator CLI, Postgres, S3 and Chromium. Own control database.
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FENCE_DETAIL } from '../../../apps/reference-field-service/src/server/eachform/fence-detail.ts';
import { stack, startStack, stopStack } from './guard-rollout/stack.ts';
import {
  APP_ENV,
  claimsOf,
  eachform,
  enforcement,
  eventually,
  FEATURE,
  health,
  jobsOn,
  PHOTOS,
  prop,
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
  sessionCookie,
  TENANTS,
  USERS,
} from './harness.ts';
import {
  build,
  type Built,
  buildPlan,
  type BuiltPlan,
  connectStudio,
  evidenceOf,
  hostChecklist,
  offer,
  outstanding,
  pageRequest,
  pageSubmit,
  publication,
  publicationApprove,
  pushSuite,
  refusalOf,
  relay,
  releaseApprove,
  reportRollout,
  requestPublication,
  useCatalog,
} from './installation-compliance/steps.ts';
import { REPO, SUITES } from './managed/stack.ts';
import { approveWaiting } from './reviews.ts';

/** The approval boundary, with photos and a checklist and no approval (tech1's jobs). */
const AT = {
  below: jobsOn('a', 'job_ic_499999', 1)[0] ?? '',
  exact: jobsOn('b', 'job_ic_500000', 1)[0] ?? '',
  above: jobsOn('a', 'job_ic_500001', 1)[0] ?? '',
};
/** $3,000 with photos and a checklist: needs no approval under C5, an approval under C2. */
const MID = jobsOn('a', 'job_ic_mid', 3);
/** Over $5,000 with photos but no checklist: the inspection workflow records it. */
const INSPECT = jobsOn('a', 'job_ic_inspect', 1)[0] ?? '';
const NO_EVIDENCE = jobsOn('b', 'job_ic_bare', 1)[0] ?? '';
const STANDARD = 'job_ic_standard';
const BIRCH = 'job_ic_birch';
const TECH1 = USERS.acmeTech1;
const APPROVAL_5000 = 'supervisor approval required for commercial jobs over $5,000';
const APPROVAL_2500 = 'supervisor approval required for commercial jobs over $2,500';

let browser: Browser;
let c5: BuiltPlan | undefined;
let approvedC5: Built | undefined;
let approvedC2: Built | undefined;
const requests: Record<string, string> = {};
const generations: Record<string, number> = {};
const refusals: Record<string, string> = {};
const digests: Record<string, unknown> = {};

const rest = (jobId: string, token: string = TECH1.apiToken) =>
  completeViaRest(jobId, token, stack().managed.appUrl);
const message = (body: unknown) => String(prop(body, 'message'));
const generationOf = async (url: string) => Number((await health(url)).generation);
const admin = () => sessionCookie(USERS.acmeAdmin.email);
const approveJob = (jobId: string) =>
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

/**
 * Waits until Studio shows publication `id` in `state` (with a reason naming `because`, when
 * given: the guard rollout's, not the runtime's); returns the view.
 */
function shown(id: string, state: string, because?: string): Promise<Record<string, unknown>> {
  return eventually(`publication ${id} ${state}`, async () => {
    const view = await publication(await admin(), id);
    const reason = view['reason'];
    const explained =
      because === undefined || (typeof reason === 'string' && reason.includes(because));
    return view['state'] === state && explained ? view : undefined;
  });
}

/** The evidence digest a passing build recorded for the guard. */
async function passingEvidence(built: Built): Promise<string> {
  const { evidence, approval } = await evidenceOf(built.id);
  expect(approval).toMatchObject({ state: 'passed' });
  expect(evidence).toEqual([expect.objectContaining({ outcome: 'passed', passed: 20, total: 20 })]);
  return String(evidence[0]?.['digest']);
}

/**
 * Publishes a passing build through Studio: offer, the admin's request, and the publisher's
 * approval with its evidence while the app stages generation `g` for it. Returns the request id.
 */
async function publish(built: Built, g: number): Promise<string> {
  const evidence = await passingEvidence(built);
  const asked = await requestPublication(await admin(), await offer(built));
  expect(asked).toMatchObject({ state: 'awaiting_approval', evidence: { state: 'passed' } });
  await step('stage', '--generation', String(g), '--guard', `${FEATURE}=${built.artifact}`);
  const id = String(asked['id']);
  const approved = await publicationApprove(
    id,
    built.artifact,
    String(asked['bindingDigest']),
    evidence,
  );
  expect({ code: approved.code, stderr: approved.stderr }).toMatchObject({ code: 0 });
  return id;
}

/** The runtimes attested the guard set naming exactly `artifact`. */
async function attestedArtifact(artifact: string): Promise<void> {
  const status: unknown = JSON.parse(await step('status'));
  const readiness = prop(status, 'readiness');
  expect(Array.isArray(readiness) && readiness.length).toBe(2);
  for (const row of Array.isArray(readiness) ? readiness : []) {
    expect(claimsOf(String(prop(row, 'attestation')))['guards']).toEqual([
      { feature: FEATURE, artifact },
    ]);
  }
}

async function withEvidence(id: string, valueCents: number, checklist = true): Promise<void> {
  await cloneJob(JOBS.acmeCommercialHigh.id, id, valueCents);
  await addVerifiedPhotos(id, TENANTS.acme.id, 3, USERS.acmeSupervisor.id);
  if (checklist) await addChecklist(id, TENANTS.acme.id, TECH1.id);
}

beforeAll(async () => {
  browser = await chromium.launch();
  await startStack({
    state: `${REPO}target/e2e-managed-installation-compliance`,
    database: 'eachform_control_e2e_installation_compliance',
    keyId: 'm5-installation-compliance-1',
    appEnv: async (managed) => ({
      EACHFORM_STUDIO_URL: managed.managementUrl,
      EACHFORM_STUDIO_BROKER_TOKEN: await connectStudio(browser, managed, ['tenant-a', 'tenant-b']),
    }),
  });
  await withEvidence(AT.below, 499_999);
  await withEvidence(AT.exact, 500_000);
  await withEvidence(AT.above, 500_001);
  for (const id of MID) {
    // oxlint-disable-next-line no-await-in-loop -- three rows
    await withEvidence(id, 300_000);
  }
  await withEvidence(INSPECT, 650_000, false);
  await cloneJob(JOBS.acmeCommercialHigh.id, NO_EVIDENCE, 300_000);
  await cloneJob(JOBS.acmeStandardHigh.id, STANDARD, 910_000);
  await cloneJob(JOBS.birchCommercialHigh.id, BIRCH, 750_000);
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
  process.stdout.write(
    `\npre-M5 generations: ${JSON.stringify(generations)}\ndigests: ${JSON.stringify(digests, null, 2)}\nrefusals: ${JSON.stringify(refusals, null, 2)}\n`,
  );
});

describe('pre-M5: Installation Compliance, one plan, gated on provider evidence', () => {
  it('a: approval refuses missing, failed, stale and wrong-artifact evidence, with the reason', async () => {
    const s = stack();
    const contracts = `${REPO}apps/reference-field-service/eachform/contracts`;
    const registered = await eachform(
      'engineer',
      'contracts',
      'push',
      `${contracts}/fieldservice.contract.json`,
      ...APP_ENV,
      '--catalog',
      `${contracts}/fieldservice.catalog.json`,
    );
    await eachform('publisher', 'contracts', 'activate', String(registered['digest']), ...APP_ENV);
    // The most permissive preset (ADR-0027): a guard still needs passing evidence and a review.
    useCatalog(String(prop(prop(registered, 'catalog'), 'digest')));
    await eachform('publisher', 'policy', 'preset', 'open', ...APP_ENV);
    generations['g0'] = Math.min(await served(s.runtimeAUrl, 1), await served(s.runtimeBUrl, 1));

    // One plan, one bundle: three pages, the storage and the guard's rules.
    c5 = await buildPlan('c5', `${s.managed.config.dir}/c5`);
    expect(Object.keys(c5.pages).toSorted()).toEqual([
      'job-inspection',
      'outstanding-inspections',
      'record-inspection',
    ]);
    digests['c5 plan'] = { ...c5, dir: undefined };

    // Missing: no provider suite yet. The author's acceptance cases ran, and never count.
    const bare = await build(c5);
    const tests = prop(bare.report, 'tests');
    expect(Array.isArray(tests) && tests.length).toBe(30);
    expect(prop(bare.report, 'evidence')).toBeUndefined();
    const missing = refusalOf(await releaseApprove(bare.id, bare.artifact));
    expect(missing).toContain(
      'No provider suite covers job.beforeComplete of installation-compliance',
    );
    expect(missing).toMatch(/\(evidence_missing\)$/);
    refusals['missing'] = missing;

    // Failed: the provider's suite is the $2,500 rule, which the $5,000 artifact does not meet.
    // The same source is built again, since its build ran no suite that now exists.
    expect(await pushSuite(SUITES[2500])).toMatchObject({ revision: 1 });
    const failing = await build(c5);
    expect(failing.id).not.toBe(bare.id);
    const failed = await evidenceOf(failing.id);
    expect(failed.evidence[0]).toMatchObject({ outcome: 'failed', passed: 17, total: 20 });
    const failedEvidence = String(failed.evidence[0]?.['digest']);
    const refusedFailed = refusalOf(await releaseApprove(failing.id, failing.artifact));
    expect(refusedFailed).toContain('17 of 20 cases passed. Failed: commercial 250001');
    expect(refusedFailed).toMatch(/\(evidence_failed\)$/);
    refusals['failed'] = refusedFailed;
    expect(refusalOf(await releaseApprove(bare.id, bare.artifact))).toContain(
      'has no provider evidence for job.beforeComplete',
    );

    // Studio explains why a request for the failing build waits, and publication approval (the
    // shared boundary) refuses it.
    const waiting = await requestPublication(await admin(), await offer(failing));
    expect(waiting).toMatchObject({
      state: 'awaiting_approval',
      evidence: { state: 'failed', code: 'evidence_failed' },
      nextStep: expect.stringContaining('runs its own tests'),
      decision: { outcome: 'review', decidedBy: 'policy' },
    });
    const reasons = prop(prop(waiting, 'decision'), 'reasons');
    expect(reasons).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'floor.guard' })]),
    );
    const viaPublication = refusalOf(
      await publicationApprove(
        String(waiting['id']),
        failing.artifact,
        String(waiting['bindingDigest']),
      ),
    );
    expect(viaPublication).toMatch(/\(evidence_failed\)$/);
    refusals['failed, publication approve'] = viaPublication;

    // The right suite: passing evidence. Another artifact's evidence is still refused, and the
    // failing build's evidence is now stale.
    const suite = await pushSuite(SUITES[5000]);
    expect(suite.revision).toBe(2);
    approvedC5 = await build(c5);
    await passingEvidence(approvedC5);
    const wrong = refusalOf(
      await releaseApprove(approvedC5.id, approvedC5.artifact, failedEvidence),
    );
    expect(wrong).toContain(`was recorded for artifact ${failing.artifact}`);
    expect(wrong).toMatch(/\(evidence_wrong_artifact\)$/);
    refusals['wrong artifact'] = wrong;
    const stale = refusalOf(await releaseApprove(failing.id, failing.artifact));
    expect(stale).toContain(`the current suite is revision 2 (${suite.digest})`);
    expect(stale).toMatch(/\(evidence_stale\)$/);
    refusals['stale'] = stale;
    digests['suites'] = { '2500': 1, '5000': suite };
    digests['c5 builds'] = {
      bare: bare.artifact,
      failing: failing.artifact,
      passing: approvedC5.artifact,
    };
  });

  it('b: C5 through Studio; a held runtime blocks the rollout, then it is active', async () => {
    const s = stack();
    if (!approvedC5) throw new Error('scenario a did not build C5');
    const g1 = (await generationOf(s.runtimeAUrl)) + 1;
    generations['c5'] = g1;
    s.proxyB.mode = 'hold';
    const id = await publish(approvedC5, g1);
    requests['c5'] = id;
    await served(s.runtimeAUrl, g1);
    await sleep(3000);
    expect(await generationOf(s.runtimeBUrl)).toBe(g1 - 1);

    // Runtime a runs the revision, but the app has not switched the guard on: not active.
    const deploying = await shown(id, 'deploying', 'job.beforeComplete');
    refusals['studio deploying'] = String(deploying['reason']);
    const stale = await refused('attest');
    expect(stale).toContain(`b: refused: generation ${g1 - 1} is older than the required ${g1}`);
    refusals['stale runtime'] = stale.trim();
    expect(await refused('activate')).toContain('b has not attested readiness');
    const blocked = await shown(id, 'blocked');
    expect(blocked).toMatchObject({
      reason: expect.stringContaining('guard rollout is blocked'),
      nextStep: expect.stringContaining('has not switched'),
    });
    refusals['studio blocked'] = String(blocked['reason']);
    const whileBlocked = await rest(MID[0] ?? '');
    expect([whileBlocked.status, message(whileBlocked.body)]).toEqual([503, FENCE_DETAIL.blocked]);

    s.proxyB.mode = 'pass';
    await served(s.runtimeBUrl, g1);
    await step('attest');
    expect(await step('activate')).toContain(`activated generation ${g1}`);
    expect(await enforcement()).toMatchObject({ state: 'open', generation: g1 });
    const active = await shown(id, 'active');
    // The approved digest, end to end: the publication, the installation, the attested set.
    expect(active['artifactDigest']).toBe(approvedC5.artifact);
    await attestedArtifact(approvedC5.artifact);
    expect((await evidenceOf(approvedC5.id)).approval).toMatchObject({ state: 'approved' });
  });

  it('c: the pages, the checklist workflow and the completion API at the boundary', async () => {
    const supervisor = await sessionCookie(USERS.acmeSupervisor.email);
    const job = await pageRequest(supervisor, 'job-inspection', { jobId: INSPECT });
    expect(job.status).toBe(200);
    expect(JSON.stringify(job.body)).toContain('"valueCents":650000');
    const requested = await pageSubmit(supervisor, {
      slug: 'job-inspection',
      pageContext: { jobId: INSPECT },
      formId: 'request',
      values: { note: 'East array, before handover' },
    });
    expect([requested.status, requested.text]).toEqual([200, expect.anything()]);
    const listed = (await outstanding(supervisor)).find((r) => r.body['jobId'] === INSPECT);
    expect(listed?.body).toMatchObject({
      status: 'outstanding',
      note: 'East array, before handover',
    });
    if (!listed) throw new Error('the inspection is not listed');

    // Without a checklist the job cannot complete; the workflow records it through the app's
    // own action, then only the approval is missing.
    expect(JSON.stringify((await rest(INSPECT)).body)).toContain('checklist');
    const recorded = await pageSubmit(supervisor, {
      slug: 'record-inspection',
      pageContext: { recordId: listed.id },
      formId: 'checklist',
      values: { panelsSecured: true, wiringChecked: true, labelsApplied: true },
      expectedVersion: listed.version,
    });
    expect([recorded.status, recorded.text]).toEqual([200, expect.anything()]);
    expect(await hostChecklist(INSPECT)).not.toBeNull();
    expect((await outstanding(supervisor)).some((r) => r.id === listed.id)).toBe(false);
    const needsApproval = await rest(INSPECT);
    expect(JSON.stringify(needsApproval.body)).toContain(APPROVAL_5000);
    expect((await approveJob(INSPECT)).status).toBe(200);
    expect((await rest(INSPECT)).status).toBe(200);

    // The completion API at the $5,000 boundary.
    expect((await rest(AT.below)).status).toBe(200);
    expect((await rest(AT.exact)).status).toBe(200);
    const above = await rest(AT.above);
    expect([above.status, prop(above.body, 'error')]).toEqual([422, 'completion_blocked']);
    expect(JSON.stringify(above.body)).toContain(APPROVAL_5000);
    refusals['500001 without approval'] = message(above.body);
    const bare = await rest(NO_EVIDENCE);
    expect(bare.status).toBe(422);
    expect(JSON.stringify(bare.body)).toContain(PHOTOS.r1);
    expect((await rest(MID[0] ?? '')).status).toBe(200);

    // Standard jobs are not checked; neither is the other tenant, which can see none of it.
    expect((await rest(STANDARD)).status).toBe(200);
    expect((await rest(BIRCH, USERS.birchTech1.apiToken)).status).toBe(200);
    const birch = await sessionCookie(USERS.birchAdmin.email);
    expect((await relay(birch, 'GET', `publications/${requests['c5'] ?? ''}`)).status).toBe(404);
    const birchPage = await pageRequest(
      await sessionCookie(USERS.birchSupervisor.email),
      'outstanding-inspections',
      {},
    );
    expect(birchPage.status).toBe(404);
  });

  it('d: the $2,500 rule goes live; Studio restores C5 at a higher generation, without new evidence', async () => {
    const s = stack();
    if (!approvedC5) throw new Error('scenario a did not build C5');
    // The provider's suite follows the rule: the $2,500 suite again, a new revision.
    expect(await pushSuite(SUITES[2500])).toMatchObject({ revision: 3 });
    const c2 = await buildPlan('c2', `${s.managed.config.dir}/c2`);
    digests['c2 plan'] = { ...c2, dir: undefined };
    expect(c2.pages).toEqual(c5?.pages);
    approvedC2 = await build(c2);
    const g2 = (await generationOf(s.runtimeAUrl)) + 1;
    generations['c2'] = g2;
    const id = await publish(approvedC2, g2);
    requests['c2'] = id;
    await served(s.runtimeAUrl, g2);
    await served(s.runtimeBUrl, g2);
    await step('attest');
    await step('activate');
    expect((await shown(id, 'active'))['artifactDigest']).toBe(approvedC2.artifact);
    expect((await shown(requests['c5'] ?? '', 'replaced'))['state']).toBe('replaced');
    const mid = await rest(MID[1] ?? '');
    expect(JSON.stringify(mid.body)).toContain(APPROVAL_2500);
    refusals['$3,000 under C2'] = message(mid.body);

    // Restore C5. Its evidence ran suite revision 2 and the current one is 3: approved revisions
    // are not re-evaluated, so the restore needs no new evidence.
    const g3 = g2 + 1;
    generations['restore'] = g3;
    await step('stage', '--generation', String(g3), '--guard', `${FEATURE}=${approvedC5.artifact}`);
    const restored = await relay(await admin(), 'POST', `features/${FEATURE}/rollback`, {
      targetArtifactDigest: approvedC5.artifact,
      expectedArtifactDigest: approvedC2.artifact,
    });
    expect([restored.status, restored.text]).toEqual([201, expect.anything()]);
    const restore = String(prop(restored.body, 'id'));
    requests['restore'] = restore;
    // No exception from the publish policy (ADR-0027): the guarded restore waits for a provider,
    // who approves it by id; the prior approval and evidence are not re-run.
    expect(prop(restored.body, 'state')).toBe('awaiting_approval');
    expect(await approveWaiting(eachform, APP_ENV, 'tenant-a')).toBe(restore);
    await served(s.runtimeAUrl, g3);
    await served(s.runtimeBUrl, g3);
    // Each committed step reports itself (the app's rollout CLI holds the Studio broker); an
    // operator can still send the state by hand, and management records it the same way.
    await reportRollout();
    await shown(restore, 'deploying', 'job.beforeComplete');
    await step('attest');
    expect(await step('activate')).toContain(`activated generation ${g3}`);
    const active = await shown(restore, 'active');
    expect(active).toMatchObject({ kind: 'rollback', artifactDigest: approvedC5.artifact });
    await attestedArtifact(approvedC5.artifact);
    expect((await rest(MID[2] ?? '')).status).toBe(200);
    digests['approved'] = { c5: approvedC5.artifact, c2: approvedC2.artifact };
  });
});

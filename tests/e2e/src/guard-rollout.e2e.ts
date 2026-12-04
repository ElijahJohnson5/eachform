// M3 slice 4 (ADR-0021): coordinated activation, emergency suspension and rollback of the
// Installation Compliance completion guard across two runtime instances. Everything is real:
// management, the build worker, two managed runtimes (b behind a proxy that can hold it on its
// generation), the built reference app with EACHFORM_GUARD_FLEET, its operator CLI and batch
// command, Postgres and Chromium. The scenarios share one control plane and run in order.
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FENCE_DETAIL } from '../../../apps/reference-field-service/src/server/eachform/fence-detail.ts';
import { stack, startStack, stopStack } from './guard-rollout/stack.ts';
import {
  APP_ENV,
  batch,
  buildAndApprove,
  claimsOf,
  eachform,
  enforcement,
  eventually,
  EXAMPLE,
  FEATURE,
  GRANTS,
  health,
  jobsOn,
  PHOTOS,
  prop,
  receipts,
  rollout,
  served,
  sleep,
  variantR2,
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

/** Tenant A jobs (clones of acmeCommercialHigh at $3,000: tech1's): allowed with evidence. */
const OK_A = jobsOn('a', 'job_gr_ok', 6);
const OK_B = jobsOn('b', 'job_gr_ok', 6);
/** Without evidence: every revision denies (photos missing). */
const NO_EVIDENCE = jobsOn('a', 'job_gr_bare', 1)[0] ?? '';
const BIRCH = ['job_gr_birch_1', 'job_gr_birch_2', 'job_gr_birch_3'];
const TECH1 = USERS.acmeTech1;

let browser: Browser;
let r1 = '';
let r2 = '';
const generations: Record<string, number> = {};
/** Verbatim refusals, printed at the end for the record. */
const refusals: Record<string, string> = {};

const rest = (jobId: string, token: string = TECH1.apiToken) =>
  completeViaRest(jobId, token, stack().managed.appUrl);
const detail = (body: unknown) => String(prop(body, 'message'));
const generationOf = async (url: string) => Number((await health(url)).generation);

/** `rollout` that must succeed (exit 0); returns its output. */
async function step(command: string, ...args: string[]): Promise<string> {
  const result = await rollout(command, ...args);
  if (result.code !== 0) {
    throw new Error(
      `guard-rollout ${command} exited ${result.code}:\n${result.stdout}${result.stderr}`,
    );
  }
  return result.stdout;
}

/** `rollout` that must be refused (exit 1); returns its output. */
async function refused(command: string, ...args: string[]): Promise<string> {
  const result = await rollout(command, ...args);
  expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
  return result.stdout;
}

/** Completes a job through the job page as tech1; returns the alert text, or 'completed'. */
async function completeInUi(jobId: string): Promise<string> {
  const { page } = await signIn(browser, TECH1.email, stack().managed.appUrl);
  try {
    await openJob(page, jobId);
    await page.getByRole('button', { name: 'Complete job' }).click();
    // (Next.js also renders an empty route-announcer alert.)
    const alert = page
      .getByRole('alert')
      .filter({ hasText: /\(reference [0-9a-f]{32}\)|can’t be completed/ });
    const outcome = await Promise.race([
      waitForCompleted(page).then(() => 'completed'),
      alert.waitFor().then(async () => (await alert.textContent()) ?? ''),
    ]);
    return outcome;
  } finally {
    await page.context().close();
  }
}

beforeAll(async () => {
  await startStack();
  for (const id of [...OK_A, ...OK_B]) {
    // oxlint-disable-next-line no-await-in-loop -- a handful of rows
    await cloneJob(JOBS.acmeCommercialHigh.id, id, 300_000);
    // oxlint-disable-next-line no-await-in-loop -- a handful of rows
    await addVerifiedPhotos(id, TENANTS.acme.id, 3, USERS.acmeSupervisor.id);
    // oxlint-disable-next-line no-await-in-loop -- a handful of rows
    await addChecklist(id, TENANTS.acme.id, TECH1.id);
  }
  await cloneJob(JOBS.acmeCommercialHigh.id, NO_EVIDENCE, 300_000);
  for (const id of BIRCH) {
    // oxlint-disable-next-line no-await-in-loop -- a handful of rows
    await cloneJob(JOBS.birchCommercialHigh.id, id, 750_000);
  }
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
  process.stdout.write(
    `\nM3 slice 4 generations: ${JSON.stringify(generations)}\nartifacts: r1 ${r1} r2 ${r2}\nrefusals: ${JSON.stringify(refusals, null, 2)}\n`,
  );
});

describe('M3 slice 4: guard rollout across two runtimes', () => {
  it('a: stage, refuse while staging and blocked, install, both attest, activate; REST, UI and batch', async () => {
    const s = stack();
    const contract = `${REPO}apps/reference-field-service/eachform/contracts/fieldservice.contract.json`;
    const registered = await eachform('engineer', 'contracts', 'push', contract, ...APP_ENV);
    await eachform('publisher', 'contracts', 'activate', String(registered['digest']), ...APP_ENV);
    const g0 = Math.min(await served(s.runtimeAUrl, 1), await served(s.runtimeBUrl, 1));
    r1 = await buildAndApprove(EXAMPLE);

    // Stage R1 for the next generation: completions stop before anything is installed.
    generations['r1'] = g0 + 1;
    expect(
      await step('stage', '--generation', String(g0 + 1), '--guard', `${FEATURE}=${r1}`),
    ).toContain(`staged generation ${g0 + 1}`);
    const staging = await rest(OK_A[0] ?? '');
    expect([staging.status, prop(staging.body, 'error'), detail(staging.body)]).toEqual([
      503,
      'completion_unavailable',
      FENCE_DETAIL.staging,
    ]);
    refusals['staging'] = detail(staging.body);

    // Neither runtime serves the candidate yet: readiness is refused, the activation too, and
    // the organization stays visibly blocked.
    const notYet = await refused('attest');
    expect(notYet).toContain(`a: refused: generation ${g0} is older than the required ${g0 + 1}`);
    expect(notYet).toContain(`b: refused: generation ${g0} is older than the required ${g0 + 1}`);
    const blocked = await refused('activate');
    expect(blocked).toContain(
      `activation of generation ${g0 + 1} refused: a has not attested readiness; b has not attested readiness`,
    );
    refusals['blocked rollout'] = blocked.trim();
    expect(await enforcement()).toMatchObject({ state: 'blocked', generation: 0 });
    const whileBlocked = await rest(OK_A[0] ?? '');
    expect([whileBlocked.status, detail(whileBlocked.body)]).toEqual([503, FENCE_DETAIL.blocked]);
    refusals['blocked'] = detail(whileBlocked.body);

    await eachform(
      'publisher',
      'install',
      'tenant-a',
      FEATURE,
      ...APP_ENV,
      '--artifact',
      r1,
      ...GRANTS,
    );
    await served(s.runtimeAUrl, g0 + 1);
    await served(s.runtimeBUrl, g0 + 1);
    expect(await step('attest')).toMatch(
      /a: instance rt-[0-9a-f]{32} boot [0-9a-f]{32} generation \d+/,
    );
    expect(await step('activate')).toContain(`activated generation ${g0 + 1}`);
    const status: unknown = JSON.parse(await step('status'));
    const readiness = prop(status, 'readiness');
    expect(Array.isArray(readiness) && readiness.length).toBe(2);
    // The guard set names the exact artifact the build produced and the publisher approved.
    for (const row of Array.isArray(readiness) ? readiness : []) {
      expect(claimsOf(String(prop(row, 'attestation')))['guards']).toEqual([
        { feature: FEATURE, artifact: r1 },
      ]);
    }

    // The same boundary for REST (member a), the page's server action (b) and batch (a and b).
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
    const denied = await rest(NO_EVIDENCE);
    expect(denied.status).toBe(422);
    expect(JSON.stringify(denied.body)).toContain(PHOTOS.r1);
    // Tenant B has no enforcement: the plain guard call, no receipt.
    expect((await rest(BIRCH[0] ?? '', USERS.birchTech1.apiToken)).status).toBe(200);

    const rows = await receipts();
    expect(rows.map((r) => [r.jobId, r.member])).toEqual(
      expect.arrayContaining([
        [OK_A[0], 'a'],
        [OK_B[0], 'b'],
        [OK_A[1], 'a'],
        [OK_B[1], 'b'],
      ]),
    );
    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((r) => r.guardSet)).size).toBe(1);
    expect(rows.every((r) => r.generation >= g0 + 1)).toBe(true);
    expect(await jobStatus(NO_EVIDENCE)).toBe('in_progress');
  });

  it('b: a restarted runtime is refused until it attests again', async () => {
    const s = stack();
    const before = (await receipts()).find((r) => r.member === 'b');
    await s.stopRuntimeB();
    await s.startRuntimeB();
    await served(s.runtimeBUrl, generations['r1'] ?? 1);
    const job = OK_B[2] ?? '';
    const refusedAfterRestart = await rest(job);
    expect([refusedAfterRestart.status, detail(refusedAfterRestart.body)]).toEqual([
      503,
      FENCE_DETAIL.unconfirmed,
    ]);
    refusals['restarted runtime'] = detail(refusedAfterRestart.body);
    expect(await jobStatus(job)).toBe('in_progress');
    expect((await receipts()).some((r) => r.jobId === job)).toBe(false);
    // a is unaffected.
    expect((await rest(OK_A[2] ?? '')).status).toBe(200);
    expect(await step('attest', '--member', 'b')).toContain('b: instance');
    expect((await rest(job)).status).toBe(200);
    const after = (await receipts()).find((r) => r.jobId === job);
    expect(after?.instance).toBe(before?.instance);
    expect(after?.boot).not.toBe(before?.boot);
  });

  it('c: a held runtime blocks the next rollout; stale and short-lease readiness are refused', async () => {
    const s = stack();
    r2 = await buildAndApprove(variantR2(`${s.managed.config.dir}/feature-r2`));
    const g1 = await generationOf(s.runtimeAUrl);
    const g2 = g1 + 1;
    generations['r2'] = g2;
    s.proxyB.mode = 'hold';
    await step('stage', '--generation', String(g2), '--guard', `${FEATURE}=${r2}`);
    await eachform(
      'publisher',
      'install',
      'tenant-a',
      FEATURE,
      ...APP_ENV,
      '--artifact',
      r2,
      ...GRANTS,
    );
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
    expect((await rest(OK_A[3] ?? '')).status).toBe(503);

    s.proxyB.mode = 'pass';
    await served(s.runtimeBUrl, g2);
    await step('attest');
    await sleep(2500);
    const old = await refused('activate', '--max-age-s', '1');
    expect(old).toMatch(
      /a attestation is \d+ s old \(max 1 s\); b attestation is \d+ s old \(max 1 s\)/,
    );
    refusals['expired readiness'] = old.trim();
    await step('attest');
    const short = await refused('activate', '--min-lease-s', '200000');
    expect(short).toMatch(
      /a the lease ends in \d+ s \(min 200000 s\); b the lease ends in \d+ s \(min 200000 s\)/,
    );
    refusals['lease'] = short.trim();
    await step('activate');
    expect(await enforcement()).toMatchObject({ state: 'open', generation: g2 });

    const denied = await rest(NO_EVIDENCE);
    expect(denied.status).toBe(422);
    expect(JSON.stringify(denied.body)).toContain(PHOTOS.r2);
    expect((await rest(OK_B[3] ?? '')).status).toBe(200);
    const last = (await receipts()).at(-1);
    expect([last?.jobId, last?.generation]).toEqual([OK_B[3], g2]);
  });

  it('d: management down: the kill switch and suspension block tenant A; tenant B and other work go on', async () => {
    const s = stack();
    await s.managed.stopManagement();
    s.writePolicies({
      protocol: 1,
      deny: [
        { feature: FEATURE, tenant: 'tenant-a', hook: 'job.beforeComplete', reason: 'incident 42' },
      ],
    });
    expect(await step('suspend', '--reason', 'incident 42: compliance rule misfires')).toContain(
      'suspended: incident 42: compliance rule misfires',
    );
    const before = (await receipts()).length;
    const viaRest = await rest(OK_A[3] ?? '');
    expect([viaRest.status, detail(viaRest.body)]).toEqual([503, FENCE_DETAIL.suspended]);
    refusals['suspended'] = detail(viaRest.body);
    expect(await completeInUi(OK_B[4] ?? '')).toContain(FENCE_DETAIL.suspended);
    const run = await batch('--tenant', 'tenant-a', '--user', TECH1.email, OK_A[4] ?? '');
    expect([run.code, run.stdout]).toEqual([1, expect.stringContaining(FENCE_DETAIL.suspended)]);
    // Both runtimes enforce the deny offline: readiness says so.
    const killed = await eventually('both runtimes apply the deny', async () => {
      const out = (await rollout('attest')).stdout;
      return out.includes('a: refused: the kill switch denies') &&
        out.includes('b: refused: the kill switch denies')
        ? out
        : undefined;
    });
    refusals['kill switch'] = killed.trim();
    // Tenant B completes; tenant A's other operations work.
    expect((await rest(BIRCH[1] ?? '', USERS.birchTech1.apiToken)).status).toBe(200);
    const approval = await call('POST', `/api/jobs/${OK_A[5] ?? ''}/approval`, {
      token: USERS.acmeSupervisor.apiToken,
      base: s.managed.appUrl,
    });
    expect(approval.status).toBe(200);
    for (const job of [OK_A[3], OK_B[4], OK_A[4]]) {
      // oxlint-disable-next-line no-await-in-loop -- three rows
      expect(await jobStatus(job ?? '')).toBe('in_progress');
    }
    expect((await receipts()).length).toBe(before);
    expect(await enforcement()).toMatchObject({ state: 'suspended' });
  });

  it('e: rollback to R1 at a higher generation through stage, both ready, reopen', async () => {
    const s = stack();
    await s.managed.startManagement();
    const g2 = generations['r2'] ?? 0;
    const g3 = g2 + 1;
    generations['rollback'] = g3;
    await step('stage', '--generation', String(g3), '--guard', `${FEATURE}=${r1}`);
    const rolledBack = await eachform(
      'publisher',
      'rollback',
      'tenant-a',
      FEATURE,
      ...APP_ENV,
      '--reason',
      'slice 4: back to R1',
    );
    expect(rolledBack).toMatchObject({ artifact: r1, previousArtifact: r2 });
    await served(s.runtimeAUrl, g3);
    await served(s.runtimeBUrl, g3);
    // The deny is still on: not ready.
    expect(await refused('attest')).toContain('the kill switch denies the hook on this member');
    s.writePolicies();
    await eventually('both runtimes lift the deny', async () =>
      (await rollout('attest')).code === 0 ? true : undefined,
    );
    expect(await step('activate')).toContain(`activated generation ${g3}`);
    const state = await enforcement();
    expect(state).toMatchObject({ state: 'open', generation: g3 });
    expect(state?.guardSet).toBe((await receipts())[0]?.guardSet);

    const denied = await rest(NO_EVIDENCE);
    expect(JSON.stringify(denied.body)).toContain(PHOTOS.r1);
    expect(JSON.stringify(denied.body)).not.toContain(PHOTOS.r2);
    expect((await rest(OK_A[3] ?? '')).status).toBe(200);
    expect((await receipts()).at(-1)).toMatchObject({ jobId: OK_A[3], generation: g3 });
  });

  it('f: stale and replayed receipts cannot authorize a completion', async () => {
    const rows = await receipts();
    const check = (row: (typeof rows)[number]) =>
      rollout(
        'check-receipt',
        '--member',
        row.member,
        '--receipt',
        row.receipt,
        '--request',
        String(claimsOf(row.receipt)['request']),
        '--trace',
        row.traceId,
      );
    const g3 = generations['rollback'] ?? 0;
    const first = rows[0];
    const ofR2 = rows.find((r) => r.generation === generations['r2']);
    const latest = rows.at(-1);
    if (!first || !ofR2 || !latest) throw new Error('missing receipts');
    const oldGeneration = await check(first);
    expect([oldGeneration.code, oldGeneration.stdout.trim()]).toEqual([
      1,
      `refused: generation ${first.generation} is older than the required ${g3}`,
    ]);
    const oldSet = await check(ofR2);
    expect(oldSet.stdout.trim()).toBe(
      `refused: generation ${ofR2.generation} is older than the required ${g3}`,
    );
    const replayed = await check(latest);
    expect([replayed.code, replayed.stdout.trim()]).toEqual([
      1,
      'refused: the receipt already authorized a completion',
    ]);
    refusals['stale receipt'] = oldGeneration.stdout.trim();
    refusals['replayed receipt'] = replayed.stdout.trim();
  });
});

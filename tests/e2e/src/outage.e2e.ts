// Exit-gate test 5: when the app can't get a valid guard decision (runtime down, wrong key,
// runtime hung), guarded completions fail closed. Documented Phase 1 default: this applies to
// tenant B too, because an unreachable runtime can't confirm that tenant B has no guards
// (docs/plans/phase1-plan.md, open question).
import { afterEach, describe, expect, it } from 'vitest';

import {
  completeViaBatch,
  completeViaRest,
  e2e,
  JOBS,
  jobStatus,
  sessionCookie,
  setRuntimePaused,
  slotRequest,
  USERS,
  useFreshData,
} from './harness.ts';

useFreshData();

const unavailable = {
  status: 503,
  body: { error: 'completion_unavailable', traceId: expect.stringMatching(/^[0-9a-f]{32}$/) },
};

describe('exit gate 5: guarded completion fails closed', () => {
  afterEach(async () => {
    await setRuntimePaused(false);
  });

  for (const [label, base] of [
    ['runtime unreachable', () => e2e().downApp],
    ['wrong signing key', () => e2e().badKeyApp],
  ] as const) {
    it(`${label}: tenant A and tenant B get 503, nothing is completed`, async () => {
      const a = await completeViaRest(JOBS.acmeCommercialHigh.id, USERS.acmeTech1.apiToken, base());
      expect(a).toMatchObject(unavailable);
      // Tenant B has no installation, but the app can't know that without the runtime.
      const b = await completeViaRest(
        JOBS.birchCommercialHigh.id,
        USERS.birchTech1.apiToken,
        base(),
      );
      expect(b).toMatchObject(unavailable);
      // Even a job no rule would block (standard, low value) waits for the runtime.
      const standard = await completeViaRest(
        JOBS.acmeStandardHigh.id,
        USERS.acmeTech1.apiToken,
        base(),
      );
      expect(standard.status).toBe(503);
      expect(await jobStatus(JOBS.acmeCommercialHigh.id)).toBe('in_progress');
      expect(await jobStatus(JOBS.birchCommercialHigh.id)).toBe('in_progress');

      // The slot renders nothing (503 to the browser, which shows no panel), no details leak.
      const slot = await slotRequest(
        await sessionCookie(USERS.acmeTech1.email),
        { slot: 'job.details.sidebar', slotContext: { jobId: JOBS.acmeCommercialHigh.id } },
        { base: base() },
      );
      expect(slot).toMatchObject({ status: 503, body: { error: 'unavailable' } });
    });
  }

  it('batch command: every guarded job fails with completion_unavailable, exit 1', async () => {
    for (const runtime of [{ url: e2e().deadRuntimeUrl }, { secret: '00'.repeat(32) }]) {
      // oxlint-disable-next-line no-await-in-loop -- sequential on purpose
      const result = await completeViaBatch(
        [
          '--tenant',
          'tenant-b',
          '--user',
          USERS.birchTech1.email,
          JOBS.birchCommercialHigh.id,
          JOBS.birchStandard.id,
        ],
        runtime,
      );
      expect(result.code).toBe(1);
      expect(result.stdout).toContain(
        `${JOBS.birchCommercialHigh.id}\tfailed\tcompletion_unavailable`,
      );
      expect(result.stdout).toContain('0 completed, 2 failed');
    }
  });

  it('runtime hung: the 100 ms deadline fails closed quickly; recovery restores the rules', async () => {
    await setRuntimePaused(true);
    const started = Date.now();
    const a = await completeViaRest(JOBS.acmeCommercialHigh.id, USERS.acmeTech1.apiToken);
    const elapsed = Date.now() - started;
    expect(a).toMatchObject(unavailable);
    expect(elapsed).toBeLessThan(2000);
    const b = await completeViaRest(JOBS.birchCommercialHigh.id, USERS.birchTech1.apiToken);
    expect(b).toMatchObject(unavailable);

    await setRuntimePaused(false);
    expect(
      (await completeViaRest(JOBS.acmeCommercialHigh.id, USERS.acmeTech1.apiToken)).status,
    ).toBe(422);
    expect(
      (await completeViaRest(JOBS.birchCommercialHigh.id, USERS.birchTech1.apiToken)).status,
    ).toBe(200);
  });
});

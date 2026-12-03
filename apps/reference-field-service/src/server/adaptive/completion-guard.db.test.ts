import { GuardDeniedError, GuardUnavailableError } from '@adaptive/server';
import { decisions } from '@adaptive/server/testing';
import { describe, expect, it } from 'vitest';

import { POST as completeJobRoute } from '../../../app/api/jobs/[id]/complete/route.ts';
import { fakeRuntime } from '../../test/adaptive-env.ts';
import { actorFor, readJob, useSeededDatabase } from '../../test/db.ts';
import { JOBS, USERS } from '../db/seed-data.ts';
import { completeJob } from '../jobs/complete-job.ts';
import { runCompleteJobs } from '../jobs/complete-jobs-batch.ts';
import { JobStateError } from '../jobs/errors.ts';
import { approveJob, markChecklistComplete } from '../jobs/evidence.ts';

useSeededDatabase();

const HIGH = JOBS.acmeCommercialHigh;
const deny = () =>
  decisions.denied('3 verified photos required, 2 provided', {
    feature: 'installation-compliance',
    reasonCode: 'compliance.photos_missing',
  });

/** `POST /api/jobs/{HIGH}/complete` as tech1, through the app's route handler. */
function postComplete(): Promise<Response> {
  return completeJobRoute(
    new Request(`http://fieldops.localhost:3000/api/jobs/${HIGH.id}/complete`, {
      method: 'POST',
      headers: { authorization: `Bearer ${USERS.acmeTech1.apiToken}` },
    }),
    { params: Promise.resolve({ id: HIGH.id }) },
  );
}

describe('completeJob with the job.beforeComplete guard', () => {
  it('sends a snapshot of host records and the session tenant and actor', async () => {
    await completeJob(await actorFor(USERS.acmeTech1), HIGH.id);
    expect(fakeRuntime.calls).toEqual([
      {
        hook: 'job.beforeComplete',
        hookVersion: '1.0.0',
        context: {
          tenantId: 'tenant-a',
          actor: { id: USERS.acmeTech1.id, roles: ['technician'] },
          traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
          appId: 'app_fieldservice',
          environment: 'development',
        },
        input: {
          job: { id: HIGH.id, kind: 'commercial', valueCents: 750_000, status: 'in_progress' },
          evidence: {
            verifiedPhotoRefs: [{ id: 'pho_acme_high_1' }, { id: 'pho_acme_high_2' }],
            checklistComplete: false,
            supervisorApproval: null,
          },
        },
      },
    ]);
  });

  it('includes the checklist and approval records once they exist', async () => {
    await markChecklistComplete(await actorFor(USERS.acmeTech1), HIGH.id);
    await approveJob(await actorFor(USERS.acmeSupervisor), HIGH.id);
    await completeJob(await actorFor(USERS.acmeSupervisor), HIGH.id);
    expect(fakeRuntime.calls[0]?.input).toMatchObject({
      evidence: {
        checklistComplete: true,
        supervisorApproval: { approved: true, approverId: USERS.acmeSupervisor.id },
      },
    });
  });

  it('blocks the completion with the reasons when a guard denies', async () => {
    fakeRuntime.decide = deny;
    const error = await completeJob(await actorFor(USERS.acmeTech1), HIGH.id).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(GuardDeniedError);
    expect(error).toMatchObject({
      code: 'completion_blocked',
      status: 422,
      blockReasons: [
        {
          feature: 'installation-compliance',
          code: 'compliance.photos_missing',
          message: '3 verified photos required, 2 provided',
        },
      ],
    });
    expect((await readJob(HIGH.id)).status).toBe('in_progress');
  });

  it('fails closed when the guard is unavailable, the runtime rejects the call or is an impostor', async () => {
    const tech = await actorFor(USERS.acmeTech1);
    for (const setup of [
      () => (fakeRuntime.decide = () => decisions.unavailable()),
      () => (fakeRuntime.decide = () => decisions.status(503)),
      () => (fakeRuntime.decide = () => decisions.status(401)),
      () => (fakeRuntime.impostor = true),
    ]) {
      setup();
      // oxlint-disable-next-line no-await-in-loop -- one case at a time
      await expect(completeJob(tech, HIGH.id)).rejects.toMatchObject({
        code: 'completion_unavailable',
        status: 503,
      });
    }
    await expect(completeJob(tech, HIGH.id)).rejects.toBeInstanceOf(GuardUnavailableError);
    expect((await readJob(HIGH.id)).status).toBe('in_progress');
  });

  it("doesn't ask the guard when the app's own checks already refuse", async () => {
    await expect(
      completeJob(await actorFor(USERS.acmeTech2), JOBS.acmeCompleted.id),
    ).rejects.toBeInstanceOf(JobStateError);
    expect(fakeRuntime.calls).toEqual([]);
  });

  it('maps a denial to 422 with reasons and an unavailable guard to 503 on the REST API', async () => {
    const post = postComplete;
    fakeRuntime.decide = deny;
    const denied = await post();
    expect(denied.status).toBe(422);
    expect(await denied.json()).toEqual({
      error: 'completion_blocked',
      message: '3 verified photos required, 2 provided',
      reasons: [
        {
          feature: 'installation-compliance',
          code: 'compliance.photos_missing',
          message: '3 verified photos required, 2 provided',
        },
      ],
      traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    fakeRuntime.decide = () => decisions.status(503);
    const unavailable = await post();
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({
      error: 'completion_unavailable',
      reasons: [],
      traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  });

  it('reports a blocked job as a failure line in the batch command', async () => {
    fakeRuntime.decide = (call) =>
      JSON.stringify(call.input).includes(HIGH.id) ? deny() : decisions.allowed();
    const lines: string[] = [];
    const out = {
      log: (line: string) => lines.push(line),
      error: (line: string) => lines.push(line),
    };
    const status = await runCompleteJobs(
      [
        '--tenant',
        'tenant-a',
        '--user',
        USERS.acmeSupervisor.email,
        HIGH.id,
        JOBS.acmeCommercialLow.id,
      ],
      out,
    );
    expect(status).toBe(1);
    expect(lines).toEqual([
      `${HIGH.id}\tfailed\tcompletion_blocked\t3 verified photos required, 2 provided`,
      `${JOBS.acmeCommercialLow.id}\tcompleted`,
      '1 completed, 1 failed',
    ]);
  });
});

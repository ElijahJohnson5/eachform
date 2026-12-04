// Exit-gate tests 1, 2, 3 and 7 through the REST API and the batch command, against the real
// runtime. The UI server-action path is covered in browser.e2e.ts.
import { describe, expect, it } from 'vitest';

import {
  addVerifiedPhotos,
  call,
  cloneJob,
  completeViaBatch,
  completeViaRest,
  JOBS,
  jobStatus,
  TENANTS,
  USERS,
  useFreshData,
} from './harness.ts';

useFreshData();

const HIGH = JOBS.acmeCommercialHigh; // commercial, 750000, 2 of 3 photos verified, tech1
const blocked = (code: string, message: string) => ({
  status: 422,
  body: {
    error: 'completion_blocked',
    message: expect.stringContaining(message),
    reasons: [{ feature: 'installation-compliance', code, message }],
  },
});

describe('exit gate 1: tenant A, commercial job over $5,000 with missing evidence', () => {
  it('is blocked on the REST API, with the reason, one requirement at a time', async () => {
    const tech = USERS.acmeTech1.apiToken;
    expect(await completeViaRest(HIGH.id, tech)).toMatchObject(
      blocked('compliance.photos_missing', '3 verified photos required, 2 provided'),
    );

    await addVerifiedPhotos(HIGH.id, TENANTS.acme.id, 1, USERS.acmeSupervisor.id);
    expect(await completeViaRest(HIGH.id, tech)).toMatchObject(
      blocked('compliance.checklist_incomplete', 'installation checklist must be complete'),
    );

    expect((await call('POST', `/api/jobs/${HIGH.id}/checklist`, { token: tech })).status).toBe(
      200,
    );
    expect(await completeViaRest(HIGH.id, tech)).toMatchObject(
      blocked(
        'compliance.supervisor_approval_missing',
        'supervisor approval required for commercial jobs over $5,000',
      ),
    );
    expect(await jobStatus(HIGH.id)).toBe('in_progress');
  });

  it('is blocked in the batch command, with a failure line and exit status 1', async () => {
    const result = await completeViaBatch([
      '--tenant',
      'tenant-a',
      '--user',
      USERS.acmeSupervisor.email,
      HIGH.id,
      JOBS.acmeStandardHigh.id,
    ]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(
      `${HIGH.id}\tfailed\tcompletion_blocked\t3 verified photos required, 2 provided`,
    );
    expect(result.stdout).toContain(`${JOBS.acmeStandardHigh.id}\tcompleted`);
    expect(await jobStatus(HIGH.id)).toBe('in_progress');
  });

  it('is blocked for every caller, including supervisors and admins', async () => {
    for (const user of [USERS.acmeSupervisor, USERS.acmeAdmin]) {
      // oxlint-disable-next-line no-await-in-loop -- sequential on purpose
      expect((await completeViaRest(HIGH.id, user.apiToken)).status).toBe(422);
    }
  });
});

describe('exit gate 2: tenant A with full evidence', () => {
  it('completes once there are 3 verified photos, a checklist and a supervisor approval', async () => {
    await addVerifiedPhotos(HIGH.id, TENANTS.acme.id, 1, USERS.acmeSupervisor.id);
    await call('POST', `/api/jobs/${HIGH.id}/checklist`, { token: USERS.acmeTech1.apiToken });
    const approval = await call('POST', `/api/jobs/${HIGH.id}/approval`, {
      token: USERS.acmeSupervisor.apiToken,
    });
    expect(approval.status).toBe(200);
    const done = await completeViaRest(HIGH.id, USERS.acmeTech1.apiToken);
    expect(done).toMatchObject({ status: 200, body: { job: { status: 'completed' } } });
  });

  it('completes through the batch command too', async () => {
    await addVerifiedPhotos(HIGH.id, TENANTS.acme.id, 1, USERS.acmeSupervisor.id);
    await call('POST', `/api/jobs/${HIGH.id}/checklist`, { token: USERS.acmeTech1.apiToken });
    await call('POST', `/api/jobs/${HIGH.id}/approval`, { token: USERS.acmeAdmin.apiToken });
    const result = await completeViaBatch([
      '--tenant',
      'tenant-a',
      '--user',
      USERS.acmeTech1.email,
      HIGH.id,
    ]);
    expect(result).toMatchObject({
      code: 0,
      stdout: expect.stringContaining('1 completed, 0 failed'),
    });
  });

  it('needs approval strictly above $5,000.00: with evidence, 499999 and 500000 complete, 500001 does not', async () => {
    const tech = USERS.acmeTech1.apiToken;
    await cloneJob(JOBS.acmeCommercialAtThreshold.id, 'job_e2e_499999', 499_999);
    await cloneJob(JOBS.acmeCommercialAtThreshold.id, 'job_e2e_500001', 500_001);
    const jobs = ['job_e2e_499999', JOBS.acmeCommercialAtThreshold.id, 'job_e2e_500001'];
    for (const id of jobs) {
      // Without evidence every commercial job is blocked, whatever its value.
      // oxlint-disable-next-line no-await-in-loop -- one job at a time
      expect(await completeViaRest(id, tech)).toMatchObject(
        blocked('compliance.photos_missing', '3 verified photos required, 0 provided'),
      );
      // oxlint-disable-next-line no-await-in-loop -- as above
      await addVerifiedPhotos(id, TENANTS.acme.id, 3, USERS.acmeSupervisor.id);
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect((await call('POST', `/api/jobs/${id}/checklist`, { token: tech })).status).toBe(200);
    }
    expect(await completeViaRest('job_e2e_500001', tech)).toMatchObject(
      blocked(
        'compliance.supervisor_approval_missing',
        'supervisor approval required for commercial jobs over $5,000',
      ),
    );
    expect(await completeViaRest('job_e2e_499999', tech)).toMatchObject({
      status: 200,
      body: { job: { valueCents: 499_999, status: 'completed' } },
    });
    expect(await completeViaRest(JOBS.acmeCommercialAtThreshold.id, tech)).toMatchObject({
      status: 200,
      body: { job: { valueCents: 500_000, status: 'completed' } },
    });
    expect(await jobStatus('job_e2e_500001')).toBe('in_progress');
  });

  it('leaves standard jobs alone and needs evidence, not approval, on small commercial jobs', async () => {
    expect((await completeViaRest(JOBS.acmeStandardHigh.id, USERS.acmeTech1.apiToken)).status).toBe(
      200,
    );
    const tech2 = USERS.acmeTech2.apiToken;
    const low = JOBS.acmeCommercialLow.id;
    expect(await completeViaRest(low, tech2)).toMatchObject(
      blocked('compliance.photos_missing', '3 verified photos required, 0 provided'),
    );
    await addVerifiedPhotos(low, TENANTS.acme.id, 3, USERS.acmeSupervisor.id);
    expect((await call('POST', `/api/jobs/${low}/checklist`, { token: tech2 })).status).toBe(200);
    expect((await completeViaRest(low, tech2)).status).toBe(200);
  });
});

describe('exit gate 3: tenant B, same job shape', () => {
  it('completes without any evidence (REST and batch)', async () => {
    const tech = USERS.birchTech1.apiToken;
    expect(await completeViaRest(JOBS.birchCommercialHigh.id, tech)).toMatchObject({
      status: 200,
      body: { job: { valueCents: 750_000, status: 'completed' } },
    });
    await cloneJob(JOBS.birchCommercialHigh.id, 'job_e2e_birch_high', 750_000);
    const result = await completeViaBatch([
      '--tenant',
      'tenant-b',
      '--user',
      USERS.birchTech1.email,
      'job_e2e_birch_high',
    ]);
    expect(result.code).toBe(0);
  });
});

describe('exit gate 7: only supervisors and admins approve', () => {
  it('refuses a technician, even on their own job, and records nothing', async () => {
    const response = await call('POST', `/api/jobs/${HIGH.id}/approval`, {
      token: USERS.acmeTech1.apiToken,
    });
    expect(response).toMatchObject({ status: 403, body: { error: 'approval_forbidden' } });
    const job = await call('GET', `/api/jobs/${HIGH.id}`, { token: USERS.acmeTech1.apiToken });
    expect(job.body).toMatchObject({ job: { approval: null } });
    // ...so the guard still blocks.
    await addVerifiedPhotos(HIGH.id, TENANTS.acme.id, 1, USERS.acmeSupervisor.id);
    await call('POST', `/api/jobs/${HIGH.id}/checklist`, { token: USERS.acmeTech1.apiToken });
    expect((await completeViaRest(HIGH.id, USERS.acmeTech1.apiToken)).body).toMatchObject({
      reasons: [{ code: 'compliance.supervisor_approval_missing' }],
    });
  });

  it("refuses another organization's supervisor (not found)", async () => {
    const response = await call('POST', `/api/jobs/${HIGH.id}/approval`, {
      token: USERS.birchSupervisor.apiToken,
    });
    expect(response.status).toBe(404);
  });

  it('ignores tenant and actor fields in request bodies', async () => {
    const response = await call('POST', `/api/jobs/${HIGH.id}/approval`, {
      token: USERS.acmeTech1.apiToken,
      body: { tenantId: 'tenant-a', role: 'supervisor', userId: USERS.acmeSupervisor.id },
    });
    expect(response.status).toBe(403);
    const complete = await call('POST', `/api/jobs/${JOBS.birchCommercialHigh.id}/complete`, {
      token: USERS.acmeAdmin.apiToken,
      body: { tenantId: 'tenant-b' },
    });
    expect(complete.status).toBe(404);
  });
});

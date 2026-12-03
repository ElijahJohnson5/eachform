import { describe, expect, it } from 'vitest';

import { POST as approvalRoute } from '../../../app/api/jobs/[id]/approval/route.ts';
import { POST as checklistRoute } from '../../../app/api/jobs/[id]/checklist/route.ts';
import { GET as getJobRoute } from '../../../app/api/jobs/[id]/route.ts';
import { actorFor, useSeededDatabase } from '../../test/db.ts';
import { getDb } from '../db/client.ts';
import { JOBS, USERS } from '../db/seed-data.ts';
import { JobForbiddenError, JobNotFoundError, JobStateError } from './errors.ts';
import { approveJob, markChecklistComplete, readJobEvidence } from './evidence.ts';

useSeededDatabase();

const HIGH = JOBS.acmeCommercialHigh;
const BASE = 'http://fieldops.localhost:3000';
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const post = (path: string, headers: Record<string, string>) =>
  new Request(`${BASE}${path}`, {
    method: 'POST',
    headers: { host: 'fieldops.localhost:3000', ...headers },
  });

describe('markChecklistComplete', () => {
  it('lets the assigned technician complete the checklist, once', async () => {
    const tech = await actorFor(USERS.acmeTech1);
    const first = await markChecklistComplete(tech, HIGH.id);
    expect(first).toMatchObject({ jobId: HIGH.id, completedBy: USERS.acmeTech1.id });

    const supervisor = await actorFor(USERS.acmeSupervisor);
    const again = await markChecklistComplete(supervisor, HIGH.id);
    expect(again).toEqual(first);
  });

  it('lets supervisors and admins complete any checklist of their organization', async () => {
    const supervisor = await actorFor(USERS.acmeSupervisor);
    const admin = await actorFor(USERS.acmeAdmin);
    expect(await markChecklistComplete(supervisor, JOBS.acmeCommercialLow.id)).toMatchObject({
      completedBy: USERS.acmeSupervisor.id,
    });
    expect(await markChecklistComplete(admin, JOBS.acmeStandardUnassigned.id)).toMatchObject({
      completedBy: USERS.acmeAdmin.id,
    });
  });

  it('hides jobs of other technicians and other organizations', async () => {
    const tech2 = await actorFor(USERS.acmeTech2);
    await expect(markChecklistComplete(tech2, HIGH.id)).rejects.toBeInstanceOf(JobNotFoundError);
    const birchAdmin = await actorFor(USERS.birchAdmin);
    await expect(markChecklistComplete(birchAdmin, HIGH.id)).rejects.toBeInstanceOf(
      JobNotFoundError,
    );
  });

  it('refuses completed jobs', async () => {
    const tech2 = await actorFor(USERS.acmeTech2);
    await expect(markChecklistComplete(tech2, JOBS.acmeCompleted.id)).rejects.toBeInstanceOf(
      JobStateError,
    );
  });
});

describe('approveJob', () => {
  it('lets supervisors and admins approve', async () => {
    const supervisor = await actorFor(USERS.acmeSupervisor);
    const admin = await actorFor(USERS.acmeAdmin);
    expect(await approveJob(supervisor, HIGH.id)).toMatchObject({
      jobId: HIGH.id,
      approvedBy: USERS.acmeSupervisor.id,
    });
    // The first approval wins.
    expect(await approveJob(admin, HIGH.id)).toMatchObject({ approvedBy: USERS.acmeSupervisor.id });
  });

  it('never lets a technician approve, not even their own job', async () => {
    const tech = await actorFor(USERS.acmeTech1);
    await expect(approveJob(tech, HIGH.id)).rejects.toBeInstanceOf(JobForbiddenError);
    expect(
      (await readJobEvidence(getDb(), { id: HIGH.id, tenantId: HIGH.tenantId })).approval,
    ).toBe(null);
  });

  it('hides jobs of other organizations from supervisors', async () => {
    const birchSupervisor = await actorFor(USERS.birchSupervisor);
    await expect(approveJob(birchSupervisor, HIGH.id)).rejects.toBeInstanceOf(JobNotFoundError);
  });

  it('refuses completed jobs', async () => {
    const supervisor = await actorFor(USERS.acmeSupervisor);
    await expect(approveJob(supervisor, JOBS.acmeCompleted.id)).rejects.toBeInstanceOf(
      JobStateError,
    );
  });
});

describe('readJobEvidence', () => {
  it('returns verified photos only, plus the checklist and approval records', async () => {
    const job = { id: HIGH.id, tenantId: HIGH.tenantId };
    expect(await readJobEvidence(getDb(), job)).toEqual({
      verifiedPhotoIds: ['pho_acme_high_1', 'pho_acme_high_2'],
      checklist: null,
      approval: null,
    });
    await markChecklistComplete(await actorFor(USERS.acmeTech1), HIGH.id);
    await approveJob(await actorFor(USERS.acmeSupervisor), HIGH.id);
    const evidence = await readJobEvidence(getDb(), job);
    expect(evidence.checklist?.completedBy).toBe(USERS.acmeTech1.id);
    expect(evidence.approval?.approvedBy).toBe(USERS.acmeSupervisor.id);
  });
});

describe('evidence REST endpoints', () => {
  it('records the checklist and approval and shows them on the job', async () => {
    const checklist = await checklistRoute(
      post(`/api/jobs/${HIGH.id}/checklist`, bearer(USERS.acmeTech1.apiToken)),
      params(HIGH.id),
    );
    expect(checklist.status).toBe(200);
    expect(await checklist.json()).toMatchObject({ checklist: { by: USERS.acmeTech1.id } });

    const approval = await approvalRoute(
      post(`/api/jobs/${HIGH.id}/approval`, bearer(USERS.acmeSupervisor.apiToken)),
      params(HIGH.id),
    );
    expect(approval.status).toBe(200);

    const job = await getJobRoute(
      new Request(`${BASE}/api/jobs/${HIGH.id}`, { headers: bearer(USERS.acmeTech1.apiToken) }),
      params(HIGH.id),
    );
    expect(await job.json()).toMatchObject({
      job: {
        checklist: { by: USERS.acmeTech1.id },
        approval: { by: USERS.acmeSupervisor.id },
      },
    });
  });

  it('answers 403 when a technician tries to approve', async () => {
    const response = await approvalRoute(
      post(`/api/jobs/${HIGH.id}/approval`, bearer(USERS.acmeTech1.apiToken)),
      params(HIGH.id),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'approval_forbidden' });
  });

  it('answers 404 across organizations and 409 for completed jobs', async () => {
    const other = await approvalRoute(
      post(`/api/jobs/${HIGH.id}/approval`, bearer(USERS.birchSupervisor.apiToken)),
      params(HIGH.id),
    );
    expect(other.status).toBe(404);
    const done = await checklistRoute(
      post(`/api/jobs/${JOBS.acmeCompleted.id}/checklist`, bearer(USERS.acmeTech2.apiToken)),
      params(JOBS.acmeCompleted.id),
    );
    expect(done.status).toBe(409);
  });

  it('rejects cookie-authenticated cross-origin posts and unauthenticated ones', async () => {
    const anonymous = await approvalRoute(
      post(`/api/jobs/${HIGH.id}/approval`, {}),
      params(HIGH.id),
    );
    expect(anonymous.status).toBe(401);
    const crossOrigin = await approvalRoute(
      post(`/api/jobs/${HIGH.id}/approval`, {
        cookie: 'fs_session=whatever',
        origin: 'https://evil.example',
      }),
      params(HIGH.id),
    );
    expect(crossOrigin.status).toBe(403);
  });
});

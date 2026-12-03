import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { POST as approvalRoute } from '../../../app/api/jobs/[id]/approval/route.ts';
import { POST as checklistRoute } from '../../../app/api/jobs/[id]/checklist/route.ts';
import { GET as getJobRoute } from '../../../app/api/jobs/[id]/route.ts';
import { actorFor, useSeededDatabase } from '../../test/db.ts';
import { getDb } from '../db/client.ts';
import { jobs } from '../db/schema.ts';
import { JOBS, USERS } from '../db/seed-data.ts';
import { JobForbiddenError, JobNotFoundError, JobStateError } from './errors.ts';
import {
  approveJob,
  canAccessJobEvidence,
  canRecordEvidence,
  markChecklistComplete,
  readJobEvidence,
  recordInspection,
} from './evidence.ts';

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

const checklistOf = async (jobId: string) =>
  (await readJobEvidence(getDb(), { id: jobId, tenantId: HIGH.tenantId })).checklist;

describe('recordInspection', () => {
  const ALL = { panelsSecured: true, wiringChecked: true, labelsApplied: true };

  it('completes the checklist only when every item is confirmed', async () => {
    const tech = await actorFor(USERS.acmeTech1);
    for (const missing of ['panelsSecured', 'wiringChecked', 'labelsApplied'] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one partial inspection at a time
      expect(await recordInspection(tech, HIGH.id, { ...ALL, [missing]: false })).toBeNull();
    }
    expect(await checklistOf(HIGH.id)).toBeNull();
    const record = await recordInspection(tech, HIGH.id, ALL);
    expect(record).toMatchObject({ jobId: HIGH.id, completedBy: USERS.acmeTech1.id });
    expect(await checklistOf(HIGH.id)).toEqual(record);
  });

  it('never withdraws a complete checklist, and the first completion wins', async () => {
    const tech = await actorFor(USERS.acmeTech1);
    const first = await recordInspection(tech, HIGH.id, ALL);
    const supervisor = await actorFor(USERS.acmeSupervisor);
    expect(await recordInspection(supervisor, HIGH.id, ALL)).toEqual(first);
    expect(await recordInspection(tech, HIGH.id, { ...ALL, wiringChecked: false })).toEqual(first);
  });

  it('has the same writers as the checklist: technician of the job, supervisors, admins', async () => {
    const admin = await actorFor(USERS.acmeAdmin);
    expect(await recordInspection(admin, JOBS.acmeStandardUnassigned.id, ALL)).toMatchObject({
      completedBy: USERS.acmeAdmin.id,
    });
    for (const user of [USERS.acmeTech2, USERS.birchAdmin]) {
      // oxlint-disable-next-line no-await-in-loop -- one actor at a time
      const actor = await actorFor(user);
      // oxlint-disable-next-line no-await-in-loop -- one actor at a time
      await expect(recordInspection(actor, HIGH.id, ALL)).rejects.toBeInstanceOf(JobNotFoundError);
      // oxlint-disable-next-line no-await-in-loop -- one actor at a time
      expect(await canRecordEvidence(actor, HIGH.id)).toBe(false);
    }
    expect(await canRecordEvidence(await actorFor(USERS.acmeTech1), HIGH.id)).toBe(true);
    expect(await checklistOf(HIGH.id)).toBeNull();
  });

  it('refuses completed jobs', async () => {
    const tech2 = await actorFor(USERS.acmeTech2);
    expect(await canRecordEvidence(tech2, JOBS.acmeCompleted.id)).toBe(false);
    await expect(recordInspection(tech2, JOBS.acmeCompleted.id, ALL)).rejects.toBeInstanceOf(
      JobStateError,
    );
  });

  it('takes the job row lock: it waits for a completion in progress, then refuses', async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const completion = getDb().transaction(async (tx) => {
      await tx.select().from(jobs).where(eq(jobs.id, HIGH.id)).for('update');
      await tx
        .update(jobs)
        .set({ status: 'completed', completedAt: new Date(), completedBy: USERS.acmeAdmin.id })
        .where(eq(jobs.id, HIGH.id));
      locked();
      await hold;
    });
    await isLocked;
    let settled = false;
    const attempt = recordInspection(await actorFor(USERS.acmeTech1), HIGH.id, ALL)
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);
    release();
    await completion;
    expect(await attempt).toBeInstanceOf(JobStateError);
    expect(await checklistOf(HIGH.id)).toBeNull();
  });
});

describe('canAccessJobEvidence', () => {
  it('reads what the actor can see, writes only while the job is open', async () => {
    const tech1 = await actorFor(USERS.acmeTech1);
    const tech2 = await actorFor(USERS.acmeTech2);
    const supervisor = await actorFor(USERS.acmeSupervisor);
    const birch = await actorFor(USERS.birchAdmin);
    const cases: [typeof tech1, string, boolean, boolean][] = [
      [tech1, HIGH.id, true, true],
      [tech2, HIGH.id, false, false], // not assigned
      [supervisor, HIGH.id, true, true],
      [birch, HIGH.id, false, false], // another organization
      [tech2, JOBS.acmeCompleted.id, true, false], // completed: read only
      [supervisor, 'job_does_not_exist', false, false],
    ];
    const results = await Promise.all(
      cases.map(async ([actor, jobId]) => [
        await canAccessJobEvidence(actor, jobId, 'read'),
        await canAccessJobEvidence(actor, jobId, 'write'),
      ]),
    );
    expect(results).toEqual(cases.map(([, , read, write]) => [read, write]));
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

import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { POST as verifyRoute } from '../../../app/api/jobs/[id]/photos/[photoId]/verify/route.ts';
import { actorFor, readJob, useSeededDatabase } from '../../test/db.ts';
import { fakeRuntime } from '../../test/eachform-env.ts';
import { getDb } from '../db/client.ts';
import { jobPhotos, jobs } from '../db/schema.ts';
import { JOBS, USERS } from '../db/seed-data.ts';
import { completeJob } from './complete-job.ts';
import {
  JobForbiddenError,
  JobNotFoundError,
  JobStateError,
  PhotoNotFoundError,
} from './errors.ts';
import { readJobEvidence, verifyPhoto } from './evidence.ts';

useSeededDatabase();

const HIGH = JOBS.acmeCommercialHigh;
const UNVERIFIED = 'pho_acme_high_3';
const BASE = 'http://fieldops.localhost:3000';

const verifyRequest = (jobId: string, photoId: string, headers: Record<string, string>) =>
  verifyRoute(
    new Request(`${BASE}/api/jobs/${jobId}/photos/${photoId}/verify`, {
      method: 'POST',
      headers: { host: 'fieldops.localhost:3000', ...headers },
    }),
    { params: Promise.resolve({ id: jobId, photoId }) },
  );

async function photo(id: string) {
  const [row] = await getDb().select().from(jobPhotos).where(eq(jobPhotos.id, id));
  if (row === undefined) throw new Error(`photo ${id} missing`);
  return row;
}

describe('verifyPhoto', () => {
  it('lets a supervisor verify a photo, with who and when, and counts it as evidence', async () => {
    const before = Date.now();
    const verified = await verifyPhoto(await actorFor(USERS.acmeSupervisor), HIGH.id, UNVERIFIED);
    expect(verified).toMatchObject({
      id: UNVERIFIED,
      verified: true,
      verifiedBy: USERS.acmeSupervisor.id,
    });
    expect(verified.verifiedAt?.getTime()).toBeGreaterThanOrEqual(before - 5_000);
    const evidence = await readJobEvidence(getDb(), { id: HIGH.id, tenantId: HIGH.tenantId });
    expect(evidence.verifiedPhotoIds).toContain(UNVERIFIED);
  });

  it('lets admins verify too', async () => {
    const verified = await verifyPhoto(await actorFor(USERS.acmeAdmin), HIGH.id, UNVERIFIED);
    expect(verified.verifiedBy).toBe(USERS.acmeAdmin.id);
  });

  it('is idempotent: the first verification wins and is never re-attributed', async () => {
    const first = await verifyPhoto(await actorFor(USERS.acmeSupervisor), HIGH.id, UNVERIFIED);
    const again = await verifyPhoto(await actorFor(USERS.acmeAdmin), HIGH.id, UNVERIFIED);
    expect(again).toEqual(first);
    // Photos verified at seed time keep their verifier.
    const seeded = await verifyPhoto(await actorFor(USERS.acmeAdmin), HIGH.id, 'pho_acme_high_1');
    expect(seeded.verifiedBy).toBe(USERS.acmeSupervisor.id);
  });

  it('never lets a technician verify, not even on their own job', async () => {
    const tech = await actorFor(USERS.acmeTech1);
    await expect(verifyPhoto(tech, HIGH.id, UNVERIFIED)).rejects.toMatchObject({
      code: 'photo_verification_forbidden',
    });
    await expect(verifyPhoto(tech, HIGH.id, UNVERIFIED)).rejects.toBeInstanceOf(JobForbiddenError);
    expect((await photo(UNVERIFIED)).verified).toBe(false);
  });

  it('scopes to the organization and the job', async () => {
    // Another organization's supervisor: the job is not found at all.
    await expect(
      verifyPhoto(await actorFor(USERS.birchSupervisor), HIGH.id, UNVERIFIED),
    ).rejects.toBeInstanceOf(JobNotFoundError);
    // A photo of another job (same organization), and of another organization, through this job.
    const supervisor = await actorFor(USERS.acmeSupervisor);
    await expect(verifyPhoto(supervisor, HIGH.id, 'pho_acme_standard_1')).rejects.toBeInstanceOf(
      PhotoNotFoundError,
    );
    await expect(verifyPhoto(supervisor, HIGH.id, 'pho_birch_high_1')).rejects.toBeInstanceOf(
      PhotoNotFoundError,
    );
    await expect(verifyPhoto(supervisor, HIGH.id, 'pho_nope')).rejects.toBeInstanceOf(
      PhotoNotFoundError,
    );
    expect((await photo('pho_birch_high_1')).verified).toBe(false);
  });

  it('refuses completed jobs', async () => {
    await getDb().insert(jobPhotos).values({
      id: 'pho_done',
      tenantId: JOBS.acmeCompleted.tenantId,
      jobId: JOBS.acmeCompleted.id,
      storageKey: 'synthetic/done.jpg',
      uploadedBy: USERS.acmeTech2.id,
    });
    await expect(
      verifyPhoto(await actorFor(USERS.acmeSupervisor), JOBS.acmeCompleted.id, 'pho_done'),
    ).rejects.toBeInstanceOf(JobStateError);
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
    // A completion that holds the job row lock and hasn't committed yet.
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
    const attempt = verifyPhoto(await actorFor(USERS.acmeSupervisor), HIGH.id, UNVERIFIED)
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);
    release();
    await completion;
    expect(await attempt).toBeInstanceOf(JobStateError);
    expect((await photo(UNVERIFIED)).verified).toBe(false);
  });

  it('a verification is final in the database too (insert-only audit fields)', async () => {
    await verifyPhoto(await actorFor(USERS.acmeSupervisor), HIGH.id, UNVERIFIED);
    const where = and(eq(jobPhotos.id, UNVERIFIED), eq(jobPhotos.tenantId, HIGH.tenantId));
    for (const change of [
      { verified: false, verifiedBy: null, verifiedAt: null },
      { verifiedBy: USERS.acmeAdmin.id },
      { verifiedAt: new Date(0) },
      { jobId: JOBS.acmeStandardHigh.id },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one change at a time
      await expect(getDb().update(jobPhotos).set(change).where(where)).rejects.toMatchObject({
        // check_violation, raised by the job_photos_verification_is_final trigger
        cause: { code: '23514' },
      });
    }
    expect(await photo(UNVERIFIED)).toMatchObject({
      verified: true,
      verifiedBy: USERS.acmeSupervisor.id,
      jobId: HIGH.id,
    });
  });

  it('completes the compliance evidence: the guard sees the third verified photo', async () => {
    await verifyPhoto(await actorFor(USERS.acmeSupervisor), HIGH.id, UNVERIFIED);
    await completeJob(await actorFor(USERS.acmeSupervisor), HIGH.id);
    expect(fakeRuntime.calls[0]?.input).toMatchObject({
      evidence: {
        verifiedPhotoRefs: [
          { id: 'pho_acme_high_1' },
          { id: 'pho_acme_high_2' },
          { id: 'pho_acme_high_3' },
        ],
      },
    });
    expect((await readJob(HIGH.id)).status).toBe('completed');
  });
});

describe('POST /api/jobs/{id}/photos/{photoId}/verify', () => {
  it('verifies for a supervisor token', async () => {
    const response = await verifyRequest(HIGH.id, UNVERIFIED, {
      authorization: `Bearer ${USERS.acmeSupervisor.apiToken}`,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      photo: {
        id: UNVERIFIED,
        verified: true,
        verifiedBy: USERS.acmeSupervisor.id,
        verifiedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      },
    });
  });

  it('answers 403 for technicians, 404 across organizations or jobs, 409 when completed', async () => {
    const tech = await verifyRequest(HIGH.id, UNVERIFIED, {
      authorization: `Bearer ${USERS.acmeTech1.apiToken}`,
    });
    expect(tech.status).toBe(403);
    expect(await tech.json()).toMatchObject({ error: 'photo_verification_forbidden' });

    const otherTenant = await verifyRequest(HIGH.id, UNVERIFIED, {
      authorization: `Bearer ${USERS.birchSupervisor.apiToken}`,
    });
    expect(otherTenant.status).toBe(404);
    expect(await otherTenant.json()).toEqual({ error: 'job_not_found' });

    const otherJob = await verifyRequest(HIGH.id, 'pho_acme_standard_1', {
      authorization: `Bearer ${USERS.acmeSupervisor.apiToken}`,
    });
    expect(otherJob.status).toBe(404);
    expect(await otherJob.json()).toEqual({ error: 'photo_not_found' });

    const done = await verifyRequest(JOBS.acmeCompleted.id, 'pho_x', {
      authorization: `Bearer ${USERS.acmeSupervisor.apiToken}`,
    });
    expect(done.status).toBe(409);
  });

  it('requires authentication and refuses cookie-authenticated cross-origin posts', async () => {
    expect((await verifyRequest(HIGH.id, UNVERIFIED, {})).status).toBe(401);
    const crossOrigin = await verifyRequest(HIGH.id, UNVERIFIED, {
      cookie: 'fs_session=whatever',
      origin: 'https://evil.example',
    });
    expect(crossOrigin.status).toBe(403);
    expect((await photo(UNVERIFIED)).verified).toBe(false);
  });
});

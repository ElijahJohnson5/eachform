import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { actorFor, readJob, useSeededDatabase } from '../../test/db.ts';
import { getDb } from '../db/client.ts';
import { jobs } from '../db/schema.ts';
import { JOBS, USERS } from '../db/seed-data.ts';
import { completeJob } from './complete-job.ts';
import { JobNotFoundError, JobStateError } from './errors.ts';

useSeededDatabase();

describe('completeJob', () => {
  it('lets the assigned technician complete an in-progress job', async () => {
    const tech = await actorFor(USERS.acmeTech1);
    const result = await completeJob(tech, JOBS.acmeCommercialHigh.id);

    expect(result).toMatchObject({
      id: JOBS.acmeCommercialHigh.id,
      status: 'completed',
      completedBy: USERS.acmeTech1.id,
    });
    expect(result.completedAt).toBeInstanceOf(Date);
    const stored = await readJob(JOBS.acmeCommercialHigh.id);
    expect(stored.status).toBe('completed');
    expect(stored.completedBy).toBe(USERS.acmeTech1.id);
  });

  it('completes scheduled jobs too', async () => {
    const tech = await actorFor(USERS.acmeTech1);
    await completeJob(tech, JOBS.acmeCommercialAtThreshold.id);
    expect((await readJob(JOBS.acmeCommercialAtThreshold.id)).status).toBe('completed');
  });

  it('applies the same rules to commercial and standard jobs of any value', async () => {
    const supervisor = await actorFor(USERS.acmeSupervisor);
    const completed = await Promise.all(
      [
        JOBS.acmeCommercialHigh,
        JOBS.acmeCommercialAtThreshold,
        JOBS.acmeCommercialLow,
        JOBS.acmeStandardHigh,
        JOBS.acmeStandardUnassigned,
      ].map((job) => completeJob(supervisor, job.id)),
    );
    expect(completed.map((job) => job.status)).toEqual(Array(5).fill('completed'));
  });

  it('lets supervisors and admins complete any job in their organization', async () => {
    const supervisor = await actorFor(USERS.acmeSupervisor);
    const admin = await actorFor(USERS.acmeAdmin);
    await completeJob(supervisor, JOBS.acmeCommercialLow.id);
    await completeJob(admin, JOBS.acmeStandardUnassigned.id);
    expect((await readJob(JOBS.acmeCommercialLow.id)).completedBy).toBe(USERS.acmeSupervisor.id);
    expect((await readJob(JOBS.acmeStandardUnassigned.id)).completedBy).toBe(USERS.acmeAdmin.id);
  });

  it("hides other technicians' jobs from a technician", async () => {
    const tech2 = await actorFor(USERS.acmeTech2);
    await expect(completeJob(tech2, JOBS.acmeCommercialHigh.id)).rejects.toBeInstanceOf(
      JobNotFoundError,
    );
    await expect(completeJob(tech2, JOBS.acmeStandardUnassigned.id)).rejects.toBeInstanceOf(
      JobNotFoundError,
    );
    expect((await readJob(JOBS.acmeCommercialHigh.id)).status).toBe('in_progress');
  });

  it('denies cross-organization completion for every role, as not found', async () => {
    const birchActors = await Promise.all(
      [USERS.birchAdmin, USERS.birchSupervisor, USERS.birchTech1].map(actorFor),
    );
    const errors = await Promise.all(
      birchActors.map((actor) =>
        completeJob(actor, JOBS.acmeCommercialHigh.id).catch((e: unknown) => e),
      ),
    );
    for (const error of errors) expect(error).toBeInstanceOf(JobNotFoundError);
    const acmeAdmin = await actorFor(USERS.acmeAdmin);
    await expect(completeJob(acmeAdmin, JOBS.birchCommercialHigh.id)).rejects.toBeInstanceOf(
      JobNotFoundError,
    );
    expect((await readJob(JOBS.acmeCommercialHigh.id)).status).toBe('in_progress');
    expect((await readJob(JOBS.birchCommercialHigh.id)).status).toBe('in_progress');
  });

  it('uses the tenant from the actor, never just the job id', async () => {
    // An actor whose membership claims another org but whose user id is assigned to the job.
    const tech = await actorFor(USERS.acmeTech1);
    await expect(
      completeJob({ ...tech, tenantId: USERS.birchTech1.tenantId }, JOBS.acmeCommercialHigh.id),
    ).rejects.toBeInstanceOf(JobNotFoundError);
  });

  it('reports unknown jobs as not found', async () => {
    const admin = await actorFor(USERS.acmeAdmin);
    await expect(completeJob(admin, 'job_does_not_exist')).rejects.toBeInstanceOf(JobNotFoundError);
  });

  it('rejects completing an already completed job and keeps the original completion', async () => {
    const admin = await actorFor(USERS.acmeAdmin);
    const before = await readJob(JOBS.acmeCompleted.id);
    const error = await completeJob(admin, JOBS.acmeCompleted.id).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JobStateError);
    expect(error).toMatchObject({ code: 'job_already_completed', status: 'completed' });
    expect(await readJob(JOBS.acmeCompleted.id)).toEqual(before);
  });

  it('serializes concurrent completions of the same job: exactly one wins', async () => {
    const tech = await actorFor(USERS.acmeTech1);
    const supervisor = await actorFor(USERS.acmeSupervisor);
    const attempts = await Promise.allSettled([
      completeJob(tech, JOBS.acmeCommercialHigh.id),
      completeJob(supervisor, JOBS.acmeCommercialHigh.id),
      completeJob(tech, JOBS.acmeCommercialHigh.id),
      completeJob(supervisor, JOBS.acmeCommercialHigh.id),
    ]);

    const fulfilled = attempts.filter((a) => a.status === 'fulfilled');
    const rejected = attempts.filter((a) => a.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(3);
    for (const r of rejected) expect(r.reason).toBeInstanceOf(JobStateError);

    const stored = await readJob(JOBS.acmeCommercialHigh.id);
    expect(stored.status).toBe('completed');
    expect(stored.completedBy).toBe(fulfilled[0]?.value.completedBy);
  });

  it('waits for a concurrent transaction holding the job lock', async () => {
    const tech = await actorFor(USERS.acmeTech1);
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });

    // Another writer locks the row and completes the job, but hasn't committed yet.
    const otherWriter = getDb().transaction(async (tx) => {
      await tx.select().from(jobs).where(eq(jobs.id, JOBS.acmeCommercialHigh.id)).for('update');
      await tx
        .update(jobs)
        .set({ status: 'completed', completedAt: new Date(), completedBy: USERS.acmeAdmin.id })
        .where(eq(jobs.id, JOBS.acmeCommercialHigh.id));
      locked();
      await lockHeld;
    });

    await isLocked;
    let settled = false;
    const attempt = completeJob(tech, JOBS.acmeCommercialHigh.id)
      .catch((e: unknown) => e)
      .finally(() => {
        settled = true;
      });
    // completeJob blocks on the row lock until the other transaction commits...
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);
    releaseLock();
    await otherWriter;
    // ...and then sees the committed state.
    expect(await attempt).toBeInstanceOf(JobStateError);
    expect((await readJob(JOBS.acmeCommercialHigh.id)).completedBy).toBe(USERS.acmeAdmin.id);
  });
});

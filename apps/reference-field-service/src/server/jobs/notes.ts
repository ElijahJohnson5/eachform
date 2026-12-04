import 'server-only';
import { randomUUID } from 'node:crypto';

import { and, eq } from 'drizzle-orm';

import type { Actor } from '../auth/actor.ts';
import { getDb } from '../db/client.ts';
import { jobNotes, jobs, type JobNote } from '../db/schema.ts';
import { JobNotFoundError } from './errors.ts';
import { canAccessJob } from './permissions.ts';

/**
 * Internal notes on a job: staff-only remarks kept by the app (table `job_notes`). Anyone who
 * can see the job may add one, whatever its status (a note about a completed job is the point:
 * e.g. why a customer issue was resolved afterwards). Insert-only and idempotent per
 * organization and request key: a retry with the same key returns the note it wrote.
 */

/** Whether the actor may add a note to the job: the job is visible to them. */
export async function canAddInternalNote(actor: Actor, jobId: string): Promise<boolean> {
  const [job] = await getDb()
    .select({ tenantId: jobs.tenantId, assignedTechnicianId: jobs.assignedTechnicianId })
    .from(jobs)
    .where(and(eq(jobs.tenantId, actor.tenantId), eq(jobs.id, jobId)));
  return job !== undefined && canAccessJob(actor, job);
}

/**
 * Adds a note to a job the actor can see, once per `idempotencyKey`.
 *
 * @throws JobNotFoundError if the job isn't visible to the actor
 */
export async function addInternalNote(
  actor: Actor,
  jobId: string,
  text: string,
  idempotencyKey: string,
): Promise<JobNote> {
  return getDb().transaction(async (tx) => {
    const [job] = await tx
      .select({ tenantId: jobs.tenantId, assignedTechnicianId: jobs.assignedTechnicianId })
      .from(jobs)
      .where(and(eq(jobs.tenantId, actor.tenantId), eq(jobs.id, jobId)))
      .for('share');
    if (job === undefined || !canAccessJob(actor, job)) throw new JobNotFoundError(jobId);
    await tx
      .insert(jobNotes)
      .values({
        id: `note_${randomUUID()}`,
        tenantId: actor.tenantId,
        jobId,
        authorId: actor.userId,
        body: text,
        idempotencyKey,
      })
      .onConflictDoNothing({ target: [jobNotes.tenantId, jobNotes.idempotencyKey] });
    const [note] = await tx
      .select()
      .from(jobNotes)
      .where(
        and(eq(jobNotes.tenantId, actor.tenantId), eq(jobNotes.idempotencyKey, idempotencyKey)),
      );
    // The key belongs to another job: never report someone else's note as this one.
    if (note === undefined || note.jobId !== jobId) throw new JobNotFoundError(jobId);
    return note;
  });
}

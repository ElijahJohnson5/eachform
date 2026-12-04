import 'server-only';
import { and, eq, sql } from 'drizzle-orm';

import type { Actor } from '../auth/actor.ts';
import { getDb, type Transaction } from '../db/client.ts';
import { jobs, type Job } from '../db/schema.ts';
import { assertCompletionAllowed } from '../eachform/completion-guard.ts';
import { JobNotFoundError, JobStateError } from './errors.ts';
import { canAccessJob } from './permissions.ts';

/**
 * Completes a job. This is the only way a job becomes `completed`: the job page, the REST API
 * and the batch script all call it.
 *
 * Runs in one transaction: the job row is locked (`FOR UPDATE`) so concurrent completions of the
 * same job serialize, and the second one sees the committed `completed` status and fails.
 *
 * @throws JobNotFoundError if the job doesn't exist, is in another organization, or isn't
 *   visible to the actor.
 * @throws JobStateError if the job is already completed.
 * @throws CompletionBlockedError if a completion rule installed for the organization denies it.
 * @throws CompletionUnavailableError if the completion rules can't be checked (fail closed).
 */
export async function completeJob(actor: Actor, jobId: string): Promise<Job> {
  return getDb().transaction(async (tx) => {
    const job = await loadAndLockJob(tx, actor.tenantId, jobId);
    assertCanComplete(actor, job, jobId);
    // Eachform guard: after our own checks, inside the transaction, with the row still locked.
    await assertCompletionAllowed(tx, actor, job);
    return markComplete(tx, job, actor);
  });
}

async function loadAndLockJob(
  tx: Transaction,
  tenantId: string,
  jobId: string,
): Promise<Job | undefined> {
  const [job] = await tx
    .select()
    .from(jobs)
    .where(and(eq(jobs.tenantId, tenantId), eq(jobs.id, jobId)))
    .for('update');
  return job;
}

function assertCanComplete(actor: Actor, job: Job | undefined, jobId: string): asserts job is Job {
  // Jobs the actor can't access are reported as missing, so ids from other organizations
  // reveal nothing.
  if (job === undefined || !canAccessJob(actor, job)) throw new JobNotFoundError(jobId);
  if (job.status === 'completed') throw new JobStateError(job.id, job.status);
}

async function markComplete(tx: Transaction, job: Job, actor: Actor): Promise<Job> {
  const [updated] = await tx
    .update(jobs)
    .set({
      status: 'completed',
      completedAt: sql`now()`,
      completedBy: actor.userId,
      updatedAt: sql`now()`,
    })
    .where(and(eq(jobs.tenantId, job.tenantId), eq(jobs.id, job.id)))
    .returning();
  if (updated === undefined) throw new JobNotFoundError(job.id);
  return updated;
}

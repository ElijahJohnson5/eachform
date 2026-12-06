import 'server-only';
import { and, asc, eq, sql } from 'drizzle-orm';

import type { Actor } from '../auth/actor.ts';
import { getDb, type Database, type Transaction } from '../db/client.ts';
import {
  jobApprovals,
  jobChecklists,
  jobPhotos,
  jobs,
  type Job,
  type JobApproval,
  type JobChecklist,
  type JobPhoto,
} from '../db/schema.ts';
import {
  JobForbiddenError,
  JobNotFoundError,
  JobStateError,
  PhotoNotFoundError,
} from './errors.ts';
import { canAccessJob, canApproveJobs } from './permissions.ts';

/**
 * Inspection evidence for a job: verified photos, a completed checklist and a supervisor
 * approval. These are the host's authoritative records. They are written only by
 * {@link markChecklistComplete}, {@link recordInspection}, {@link approveJob} and
 * {@link verifyPhoto}, which authorize the actor and scope everything to the actor's
 * organization.
 *
 * The records are insert-only (a photo verification is final once set), and all the writers
 * lock the job row (`FOR UPDATE`) first, the same lock `completeJob` holds while it reads the
 * evidence. So evidence can't change between the moment completion reads it and the moment
 * completion commits.
 */
export interface JobEvidence {
  /** Ids of the job's photos a supervisor verified, oldest first. */
  readonly verifiedPhotoIds: readonly string[];
  readonly checklist: JobChecklist | null;
  readonly approval: JobApproval | null;
}

/** Reads the evidence for a job the caller already loaded (and, in a completion, locked). */
export async function readJobEvidence(
  db: Database | Transaction,
  job: Pick<Job, 'id' | 'tenantId'>,
): Promise<JobEvidence> {
  const scope = (table: typeof jobChecklists | typeof jobApprovals) =>
    and(eq(table.tenantId, job.tenantId), eq(table.jobId, job.id));
  // One after another: inside a transaction they share one connection.
  const photos = await db
    .select({ id: jobPhotos.id })
    .from(jobPhotos)
    .where(
      and(
        eq(jobPhotos.tenantId, job.tenantId),
        eq(jobPhotos.jobId, job.id),
        eq(jobPhotos.verified, true),
      ),
    )
    .orderBy(asc(jobPhotos.uploadedAt), asc(jobPhotos.id));
  const [checklist] = await db.select().from(jobChecklists).where(scope(jobChecklists));
  const [approval] = await db.select().from(jobApprovals).where(scope(jobApprovals));
  return {
    verifiedPhotoIds: photos.map((photo) => photo.id),
    checklist: checklist ?? null,
    approval: approval ?? null,
  };
}

/**
 * Records that the job's inspection checklist is complete. Anyone who can work on the job (its
 * technician, or a supervisor or admin of the organization) may do it. Idempotent: the first
 * record wins and is returned on later calls.
 *
 * @throws JobNotFoundError if the job isn't visible to the actor
 * @throws JobStateError if the job is already completed
 */
export async function markChecklistComplete(actor: Actor, jobId: string): Promise<JobChecklist> {
  return getDb().transaction(async (tx) => {
    const job = await lockOpenJob(tx, actor, jobId);
    await insertChecklist(tx, actor, job);
    const record = await readChecklist(tx, job);
    if (record === null) throw new JobNotFoundError(jobId);
    return record;
  });
}

/** The items of an installation inspection, as the person who did it confirms them. */
export interface InspectionItems {
  readonly panelsSecured: boolean;
  readonly wiringChecked: boolean;
  readonly labelsApplied: boolean;
}

/** True when every item of the installation inspection is confirmed. */
export function inspectionPassed(items: InspectionItems): boolean {
  return items.panelsSecured && items.wiringChecked && items.labelsApplied;
}

/**
 * Records an installation inspection of the job. When every item is confirmed, the job's
 * checklist becomes complete: the same insert-only record, writer rules and job row lock as
 * {@link markChecklistComplete} (the first completion wins). Otherwise nothing is written, and
 * a checklist that is already complete stays complete (evidence is never withdrawn).
 *
 * @returns the job's checklist record, or null while it isn't complete
 * @throws JobNotFoundError if the job isn't visible to the actor
 * @throws JobStateError if the job is already completed
 */
export async function recordInspection(
  actor: Actor,
  jobId: string,
  items: InspectionItems,
): Promise<JobChecklist | null> {
  return getDb().transaction(async (tx) => {
    const job = await lockOpenJob(tx, actor, jobId);
    if (inspectionPassed(items)) await insertChecklist(tx, actor, job);
    return readChecklist(tx, job);
  });
}

/**
 * Whether the actor may record evidence for the job right now: it is visible to them (their
 * organization; technicians only their own jobs) and not completed. A pre-check without the
 * lock; the writers check again under it.
 */
export async function canRecordEvidence(actor: Actor, jobId: string): Promise<boolean> {
  return canAccessJobEvidence(actor, jobId, 'write');
}

/**
 * The app's access rule for data kept about a job, such as inspection answers: `read` when the
 * job is visible to the actor (their organization; technicians only their own jobs), `write`
 * when it is also still open. Anything that isn't a job of the actor's organization is neither.
 */
export async function canAccessJobEvidence(
  actor: Actor,
  jobId: string,
  access: 'read' | 'write',
): Promise<boolean> {
  return (await jobEvidenceAccess(actor, jobId, access)) === 'allowed';
}

/**
 * {@link canAccessJobEvidence}, saying why not: `hidden` when the job is not visible to the actor
 * (or does not exist), `completed` when it is visible but completed and `access` is `write`.
 */
export async function jobEvidenceAccess(
  actor: Actor,
  jobId: string,
  access: 'read' | 'write',
): Promise<'allowed' | 'hidden' | 'completed'> {
  const [job] = await getDb()
    .select({
      tenantId: jobs.tenantId,
      assignedTechnicianId: jobs.assignedTechnicianId,
      status: jobs.status,
    })
    .from(jobs)
    .where(and(eq(jobs.tenantId, actor.tenantId), eq(jobs.id, jobId)));
  if (job === undefined || !canAccessJob(actor, job)) return 'hidden';
  return access === 'read' || job.status !== 'completed' ? 'allowed' : 'completed';
}

async function insertChecklist(tx: Transaction, actor: Actor, job: Job): Promise<void> {
  await tx
    .insert(jobChecklists)
    .values({ jobId: job.id, tenantId: job.tenantId, completedBy: actor.userId })
    .onConflictDoNothing();
}

async function readChecklist(tx: Transaction, job: Job): Promise<JobChecklist | null> {
  const [record] = await tx
    .select()
    .from(jobChecklists)
    .where(and(eq(jobChecklists.tenantId, job.tenantId), eq(jobChecklists.jobId, job.id)));
  return record ?? null;
}

/**
 * Records a supervisor approval for the job. Only supervisors and admins of the job's
 * organization may approve. Idempotent: the first approval wins and is returned on later calls.
 *
 * @throws JobNotFoundError if the job isn't visible to the actor
 * @throws JobForbiddenError if the actor is a technician
 * @throws JobStateError if the job is already completed
 */
export async function approveJob(actor: Actor, jobId: string): Promise<JobApproval> {
  return getDb().transaction(async (tx) => {
    const job = await lockOpenJob(tx, actor, jobId);
    if (!canApproveJobs(actor.role)) throw new JobForbiddenError(job.id);
    await tx
      .insert(jobApprovals)
      .values({ jobId: job.id, tenantId: job.tenantId, approvedBy: actor.userId })
      .onConflictDoNothing();
    const [record] = await tx
      .select()
      .from(jobApprovals)
      .where(and(eq(jobApprovals.tenantId, job.tenantId), eq(jobApprovals.jobId, job.id)));
    if (record === undefined) throw new JobNotFoundError(jobId);
    return record;
  });
}

/**
 * Marks one of the job's photos as verified by the actor. Only supervisors and admins of the
 * job's organization may verify. The verification (`verified`, `verified_by`, `verified_at`) is
 * final: idempotent, the first verification wins and is returned on later calls, and the
 * database refuses to change it afterwards (migration 0003).
 *
 * Takes the same job row lock as completion and the other evidence writers, so a completion
 * either saw the photo unverified and committed first, or sees it verified.
 *
 * @throws JobNotFoundError if the job isn't visible to the actor
 * @throws JobForbiddenError (`photo_verification_forbidden`) if the actor is a technician
 * @throws PhotoNotFoundError if the photo doesn't belong to this job
 * @throws JobStateError if the job is already completed
 */
export async function verifyPhoto(actor: Actor, jobId: string, photoId: string): Promise<JobPhoto> {
  return getDb().transaction(async (tx) => {
    const job = await lockOpenJob(tx, actor, jobId);
    if (!canApproveJobs(actor.role)) throw new JobForbiddenError(job.id, 'verifyPhoto');
    const photo = and(
      eq(jobPhotos.tenantId, job.tenantId),
      eq(jobPhotos.jobId, job.id),
      eq(jobPhotos.id, photoId),
    );
    await tx
      .update(jobPhotos)
      .set({ verified: true, verifiedBy: actor.userId, verifiedAt: sql`now()` })
      .where(and(photo, eq(jobPhotos.verified, false)));
    const [record] = await tx.select().from(jobPhotos).where(photo);
    if (record === undefined) throw new PhotoNotFoundError(job.id, photoId);
    return record;
  });
}

/** Loads and locks a job of the actor's organization that the actor can access and isn't done. */
async function lockOpenJob(tx: Transaction, actor: Actor, jobId: string): Promise<Job> {
  const [job] = await tx
    .select()
    .from(jobs)
    .where(and(eq(jobs.tenantId, actor.tenantId), eq(jobs.id, jobId)))
    .for('update');
  if (job === undefined || !canAccessJob(actor, job)) throw new JobNotFoundError(jobId);
  if (job.status === 'completed') throw new JobStateError(job.id, job.status);
  return job;
}

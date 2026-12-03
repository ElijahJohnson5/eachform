import 'server-only';
import { and, asc, eq, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import type { Actor } from '../auth/actor.ts';
import type { Database } from '../db/client.ts';
import { jobPhotos, jobs, tenants, users, type Job, type Tenant } from '../db/schema.ts';
import { canAccessJob, seesAllTenantJobs } from './permissions.ts';

export interface JobSummary {
  readonly id: string;
  readonly title: string;
  readonly kind: Job['kind'];
  readonly valueCents: number;
  readonly status: Job['status'];
  readonly customerName: string;
  readonly scheduledFor: string;
  readonly technicianName: string | null;
}

export interface JobPhotoView {
  readonly id: string;
  readonly storageKey: string;
  readonly caption: string;
  readonly uploadedBy: { readonly id: string; readonly name: string };
  readonly uploadedAt: Date;
  readonly verified: boolean;
  readonly verifiedBy: { readonly id: string; readonly name: string } | null;
  readonly verifiedAt: Date | null;
}

export interface JobDetails {
  readonly job: Job;
  readonly technician: {
    readonly id: string;
    readonly name: string;
    readonly email: string;
  } | null;
  readonly completedByName: string | null;
  readonly photos: readonly JobPhotoView[];
}

const technician = alias(users, 'technician');
const completer = alias(users, 'completer');

function visibleJobsFilter(actor: Actor): SQL | undefined {
  return seesAllTenantJobs(actor.role)
    ? eq(jobs.tenantId, actor.tenantId)
    : and(eq(jobs.tenantId, actor.tenantId), eq(jobs.assignedTechnicianId, actor.userId));
}

/** Jobs visible to the actor, by scheduled date. */
export async function listJobsForActor(db: Database, actor: Actor): Promise<JobSummary[]> {
  return db
    .select({
      id: jobs.id,
      title: jobs.title,
      kind: jobs.kind,
      valueCents: jobs.valueCents,
      status: jobs.status,
      customerName: jobs.customerName,
      scheduledFor: jobs.scheduledFor,
      technicianName: technician.name,
    })
    .from(jobs)
    .leftJoin(technician, eq(technician.id, jobs.assignedTechnicianId))
    .where(visibleJobsFilter(actor))
    .orderBy(asc(jobs.scheduledFor), asc(jobs.id));
}

/** One job with its photos, or null if it doesn't exist or the actor can't access it. */
export async function getJobForActor(
  db: Database,
  actor: Actor,
  jobId: string,
): Promise<JobDetails | null> {
  const [row] = await db
    .select({ job: jobs, technician: technician, completedByName: completer.name })
    .from(jobs)
    .leftJoin(technician, eq(technician.id, jobs.assignedTechnicianId))
    .leftJoin(completer, eq(completer.id, jobs.completedBy))
    .where(and(eq(jobs.tenantId, actor.tenantId), eq(jobs.id, jobId)))
    .limit(1);
  if (row === undefined || !canAccessJob(actor, row.job)) return null;

  const uploader = alias(users, 'uploader');
  const verifier = alias(users, 'verifier');
  const photoRows = await db
    .select({ photo: jobPhotos, uploaderName: uploader.name, verifierName: verifier.name })
    .from(jobPhotos)
    .innerJoin(uploader, eq(uploader.id, jobPhotos.uploadedBy))
    .leftJoin(verifier, eq(verifier.id, jobPhotos.verifiedBy))
    .where(and(eq(jobPhotos.tenantId, actor.tenantId), eq(jobPhotos.jobId, jobId)))
    .orderBy(asc(jobPhotos.uploadedAt), asc(jobPhotos.id));

  return {
    job: row.job,
    technician:
      row.technician === null
        ? null
        : { id: row.technician.id, name: row.technician.name, email: row.technician.email },
    completedByName: row.completedByName,
    photos: photoRows.map(({ photo, uploaderName, verifierName }) => ({
      id: photo.id,
      storageKey: photo.storageKey,
      caption: photo.caption,
      uploadedBy: { id: photo.uploadedBy, name: uploaderName },
      uploadedAt: photo.uploadedAt,
      verified: photo.verified,
      verifiedBy:
        photo.verifiedBy === null ? null : { id: photo.verifiedBy, name: verifierName ?? '' },
      verifiedAt: photo.verifiedAt,
    })),
  };
}

export async function getTenant(db: Database, tenantId: string): Promise<Tenant | null> {
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  return tenant ?? null;
}

import 'server-only';
import { GuardBlockedError } from '@adaptive/server';

import { authenticateRequest } from '../auth/request-auth.ts';
import { getDb } from '../db/client.ts';
import type { Job } from '../db/schema.ts';
import { completeJob } from '../jobs/complete-job.ts';
import {
  JobForbiddenError,
  JobNotFoundError,
  JobStateError,
  PhotoNotFoundError,
} from '../jobs/errors.ts';
import { approveJob, markChecklistComplete, verifyPhoto } from '../jobs/evidence.ts';
import {
  getJobForActor,
  listJobsForActor,
  type EvidenceRecordView,
  type JobDetails,
} from '../jobs/queries.ts';

// REST API: GET /api/jobs, GET /api/jobs/{id}, POST /api/jobs/{id}/complete,
// POST /api/jobs/{id}/checklist, POST /api/jobs/{id}/approval,
// POST /api/jobs/{id}/photos/{photoId}/verify.
// Authenticated with `Authorization: Bearer <api token>` or the browser session cookie.

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

function errorResponse(status: number, error: string, message?: string): Response {
  return json(message === undefined ? { error } : { error, message }, status);
}

function jobJson(job: Job) {
  return {
    id: job.id,
    title: job.title,
    kind: job.kind,
    valueCents: job.valueCents,
    status: job.status,
    customerName: job.customerName,
    siteAddress: job.siteAddress,
    scheduledFor: job.scheduledFor,
    assignedTechnicianId: job.assignedTechnicianId,
    completedAt: job.completedAt?.toISOString() ?? null,
    completedBy: job.completedBy,
  };
}

function evidenceJson(record: EvidenceRecordView | null) {
  return record === null ? null : { by: record.by.id, at: record.at.toISOString() };
}

function jobDetailsJson({ job, photos, checklist, approval }: JobDetails) {
  return {
    ...jobJson(job),
    photos: photos.map((p) => ({
      id: p.id,
      storageKey: p.storageKey,
      caption: p.caption,
      uploadedBy: p.uploadedBy.id,
      uploadedAt: p.uploadedAt.toISOString(),
      verified: p.verified,
      verifiedBy: p.verifiedBy?.id ?? null,
      verifiedAt: p.verifiedAt?.toISOString() ?? null,
    })),
    checklist: evidenceJson(checklist),
    approval: evidenceJson(approval),
  };
}

export async function handleListJobs(request: Request): Promise<Response> {
  const auth = await authenticateRequest(getDb(), request);
  if (!auth.ok) return errorResponse(auth.status, auth.error);
  const jobs = await listJobsForActor(getDb(), auth.actor);
  return json({ jobs });
}

export async function handleGetJob(request: Request, jobId: string): Promise<Response> {
  const auth = await authenticateRequest(getDb(), request);
  if (!auth.ok) return errorResponse(auth.status, auth.error);
  const details = await getJobForActor(getDb(), auth.actor, jobId);
  if (details === null) return errorResponse(404, 'job_not_found');
  return json({ job: jobDetailsJson(details) });
}

export async function handleCompleteJob(request: Request, jobId: string): Promise<Response> {
  const auth = await authenticateRequest(getDb(), request);
  if (!auth.ok) return errorResponse(auth.status, auth.error);
  try {
    const job = await completeJob(auth.actor, jobId);
    return json({ job: jobJson(job) });
  } catch (error) {
    if (error instanceof JobNotFoundError) return errorResponse(404, error.code);
    if (error instanceof JobStateError) return errorResponse(409, error.code, error.message);
    // A completion rule said "not yet" (422, distinct from 409) or couldn't be checked (503).
    if (error instanceof GuardBlockedError) {
      const { code, detail, reasons, traceId, status } = error.toProblemDetails();
      return json({ error: code, message: detail, reasons, traceId }, status);
    }
    throw error;
  }
}

export async function handleMarkChecklistComplete(
  request: Request,
  jobId: string,
): Promise<Response> {
  const auth = await authenticateRequest(getDb(), request);
  if (!auth.ok) return errorResponse(auth.status, auth.error);
  try {
    const record = await markChecklistComplete(auth.actor, jobId);
    return json({
      checklist: { by: record.completedBy, at: record.completedAt.toISOString() },
    });
  } catch (error) {
    if (error instanceof JobNotFoundError) return errorResponse(404, error.code);
    if (error instanceof JobStateError) return errorResponse(409, error.code, error.message);
    throw error;
  }
}

export async function handleVerifyPhoto(
  request: Request,
  jobId: string,
  photoId: string,
): Promise<Response> {
  const auth = await authenticateRequest(getDb(), request);
  if (!auth.ok) return errorResponse(auth.status, auth.error);
  try {
    const photo = await verifyPhoto(auth.actor, jobId, photoId);
    return json({
      photo: {
        id: photo.id,
        verified: photo.verified,
        verifiedBy: photo.verifiedBy,
        verifiedAt: photo.verifiedAt?.toISOString() ?? null,
      },
    });
  } catch (error) {
    if (error instanceof JobNotFoundError) return errorResponse(404, error.code);
    if (error instanceof PhotoNotFoundError) return errorResponse(404, error.code);
    if (error instanceof JobForbiddenError) return errorResponse(403, error.code, error.message);
    if (error instanceof JobStateError) return errorResponse(409, error.code, error.message);
    throw error;
  }
}

export async function handleApproveJob(request: Request, jobId: string): Promise<Response> {
  const auth = await authenticateRequest(getDb(), request);
  if (!auth.ok) return errorResponse(auth.status, auth.error);
  try {
    const record = await approveJob(auth.actor, jobId);
    return json({ approval: { by: record.approvedBy, at: record.approvedAt.toISOString() } });
  } catch (error) {
    if (error instanceof JobNotFoundError) return errorResponse(404, error.code);
    if (error instanceof JobForbiddenError) return errorResponse(403, error.code, error.message);
    if (error instanceof JobStateError) return errorResponse(409, error.code, error.message);
    throw error;
  }
}

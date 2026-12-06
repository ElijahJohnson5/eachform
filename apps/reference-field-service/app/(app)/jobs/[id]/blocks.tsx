import { cache } from 'react';

import { requireActor } from '../../../../src/server/auth/current-actor.ts';
import { getDb } from '../../../../src/server/db/client.ts';
import { canApproveJobs } from '../../../../src/server/jobs/permissions.ts';
import { getJobForActor } from '../../../../src/server/jobs/queries.ts';
import { formatCents, formatDay, formatTimestamp, kindLabel } from '../../../../src/ui/format.ts';
import { StatusBadge } from '../../../../src/ui/status-badge.tsx';
import { EvidenceForm } from './evidence-form.tsx';
import { Card, EvidenceStatus, Field } from './job-cards.tsx';
import { VerifyPhotoForm } from './verify-photo-form.tsx';

// The job page's main-column cards as host blocks (E6-x experiment,
// src/server/eachform-regions.ts): each takes only the region's context, the job id, and
// resolves the job itself for the signed-in user with our own rule (getJobForActor:
// tenant-scoped, technicians only their jobs). A job the user may not see renders nothing,
// whoever placed the block. The page and its blocks share one lookup per request (cache).

export const jobFor = cache(async (jobId: string) =>
  getJobForActor(getDb(), await requireActor(), jobId),
);

interface BlockProps {
  readonly jobId: string;
}

/** `jobSummary`: schedule, type, value, status and completion. */
export async function JobSummaryBlock({ jobId }: BlockProps) {
  const details = await jobFor(jobId);
  if (details === null) return null;
  const { job, completedByName } = details;
  return (
    <Card title="Details">
      <dl className="grid gap-x-6 gap-y-3 text-sm @md:grid-cols-2">
        <Field label="Scheduled for">{formatDay(job.scheduledFor)}</Field>
        <Field label="Type">{kindLabel(job.kind)}</Field>
        <Field label="Value">{formatCents(job.valueCents)}</Field>
        <Field label="Status">
          <StatusBadge status={job.status} />
        </Field>
        {job.completedAt !== null && (
          <Field label="Completed">
            {formatTimestamp(job.completedAt)}
            {completedByName !== null && ` by ${completedByName}`}
          </Field>
        )}
      </dl>
    </Card>
  );
}

/** `jobPhotos`: the photos, with verification for supervisors and admins on open jobs. */
export async function JobPhotosBlock({ jobId }: BlockProps) {
  const [details, actor] = await Promise.all([jobFor(jobId), requireActor()]);
  if (details === null) return null;
  const { job, photos } = details;
  const open = job.status !== 'completed';
  return (
    <Card title={`Photos (${photos.length})`}>
      {photos.length === 0 ? (
        <p className="text-sm text-slate-600">No photos uploaded.</p>
      ) : (
        <ul className="divide-y divide-slate-100">
          {photos.map((photo) => (
            <li key={photo.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
              <div>
                <p className="text-sm font-medium">{photo.caption || photo.id}</p>
                <p className="text-xs text-slate-500">
                  Uploaded by {photo.uploadedBy.name} · {formatTimestamp(photo.uploadedAt)}
                </p>
              </div>
              {photo.verified ? (
                <span className="text-xs font-medium text-emerald-800">
                  Verified{photo.verifiedBy !== null && ` by ${photo.verifiedBy.name}`}
                </span>
              ) : (
                <div className="flex items-center gap-3">
                  <span className="text-xs font-medium text-slate-500">Not verified</span>
                  {open && canApproveJobs(actor.role) && (
                    <VerifyPhotoForm jobId={job.id} photoId={photo.id} />
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** `jobChecklist`: the inspection checklist and supervisor approval, with their forms. */
export async function JobChecklistBlock({ jobId }: BlockProps) {
  const [details, actor] = await Promise.all([jobFor(jobId), requireActor()]);
  if (details === null) return null;
  const { job, checklist, approval } = details;
  const open = job.status !== 'completed';
  return (
    <Card title="Inspection">
      <dl className="grid gap-x-6 gap-y-3 text-sm @md:grid-cols-2">
        <Field label="Checklist">
          <EvidenceStatus record={checklist} done="Complete" missing="Not complete" />
          {open && checklist === null && <EvidenceForm jobId={job.id} kind="checklist" />}
        </Field>
        <Field label="Supervisor approval">
          <EvidenceStatus record={approval} done="Approved" missing="Not approved" />
          {open && approval === null && canApproveJobs(actor.role) && (
            <EvidenceForm jobId={job.id} kind="approval" />
          )}
        </Field>
      </dl>
    </Card>
  );
}

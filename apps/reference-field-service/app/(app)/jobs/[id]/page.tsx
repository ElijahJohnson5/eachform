import { EachformSlot } from '@eachform/react';
import { StudioLauncher } from '@eachform/studio';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';

import { requireActor } from '../../../../src/server/auth/current-actor.ts';
import { getDb } from '../../../../src/server/db/client.ts';
import { canApproveJobs } from '../../../../src/server/jobs/permissions.ts';
import { getJobForActor, type EvidenceRecordView } from '../../../../src/server/jobs/queries.ts';
import { fieldOpsComponents } from '../../../../src/ui/eachform-components.tsx';
import { formatCents, formatDay, formatTimestamp, kindLabel } from '../../../../src/ui/format.ts';
import { StatusBadge } from '../../../../src/ui/status-badge.tsx';
import { CompleteJobForm } from './complete-job-form.tsx';
import { EvidenceForm } from './evidence-form.tsx';
import { VerifyPhotoForm } from './verify-photo-form.tsx';

interface JobPageProps {
  readonly params: Promise<{ id: string }>;
}

export const metadata: Metadata = { title: 'Job' };

export default async function JobPage({ params }: JobPageProps) {
  const { id } = await params;
  const actor = await requireActor();
  const details = await getJobForActor(getDb(), actor, id);
  if (details === null) notFound();
  const { job, technician, photos, completedByName, checklist, approval } = details;
  const open = job.status !== 'completed';

  return (
    <>
      <nav aria-label="Breadcrumb" className="text-sm">
        <Link href="/jobs" className="text-blue-800 hover:underline">
          Jobs
        </Link>
        <span className="text-slate-400"> / </span>
        <span className="text-slate-600">{job.id}</span>
      </nav>

      <div className="mt-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">{job.title}</h1>
          <p className="mt-1 flex items-center gap-2 text-slate-600">
            <StatusBadge status={job.status} />
            <span>
              {kindLabel(job.kind)} job · {formatCents(job.valueCents)}
            </span>
          </p>
        </div>
        <div className="flex flex-wrap items-start gap-3">
          {/* Renders only where the Studio drawer is mounted (admins). */}
          <StudioLauncher
            surface="job.details.sidebar"
            context={{ jobId: job.id }}
            className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100"
          />
          {job.status !== 'completed' && <CompleteJobForm jobId={job.id} />}
        </div>
      </div>

      <div className="mt-8 grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Card title="Details">
            <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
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

          <Card title={`Photos (${photos.length})`}>
            {photos.length === 0 ? (
              <p className="text-sm text-slate-600">No photos uploaded.</p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {photos.map((photo) => (
                  <li
                    key={photo.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-3"
                  >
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

          <Card title="Inspection">
            <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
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
        </div>

        <aside className="space-y-6" aria-label="Job information">
          <Card title="Customer">
            <p className="text-sm font-medium">{job.customerName}</p>
            <p className="mt-1 text-sm text-slate-600">{job.siteAddress}</p>
          </Card>
          <Card title="Assignment">
            {technician === null ? (
              <p className="text-sm text-slate-600">Unassigned</p>
            ) : (
              <>
                <p className="text-sm font-medium">{technician.name}</p>
                <p className="mt-1 text-sm text-slate-600">{technician.email}</p>
              </>
            )}
          </Card>
          {/* Feature panels installed for the organization; nothing when there are none. */}
          <EachformSlot
            name="job.details.sidebar"
            context={{ jobId: job.id }}
            components={fieldOpsComponents}
          />
        </aside>
      </div>
    </>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-lg border border-slate-200 bg-white p-5">
      <h2 className="mb-3 text-sm font-semibold tracking-wide text-slate-500 uppercase">{title}</h2>
      {children}
    </section>
  );
}

function EvidenceStatus(props: {
  record: EvidenceRecordView | null;
  done: string;
  missing: string;
}) {
  const { record, done, missing } = props;
  if (record === null) return <span className="text-slate-500">{missing}</span>;
  return (
    <span className="text-emerald-800">
      {done} by {record.by.name} · {formatTimestamp(record.at)}
    </span>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-slate-500">{label}</dt>
      <dd className="mt-0.5 font-medium">{children}</dd>
    </div>
  );
}

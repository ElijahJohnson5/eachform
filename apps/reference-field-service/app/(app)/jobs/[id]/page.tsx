import { EachformSlot } from '@eachform/react';
import { EachformRegion } from '@eachform/react/regions-experimental';
import { experimentalResolveRegion, regionBlocks } from '@eachform/server/regions-experimental';
import { StudioLauncher } from '@eachform/studio';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { requireActor } from '../../../../src/server/auth/current-actor.ts';
import { JOB_MAIN_REGION } from '../../../../src/server/eachform-regions.ts';
import { eachform, trustedContextFor } from '../../../../src/server/eachform.ts';
import { fieldOpsComponents } from '../../../../src/ui/eachform-components.tsx';
import { fieldOpsRegionComponents } from '../../../../src/ui/eachform-region.tsx';
import { formatCents, kindLabel } from '../../../../src/ui/format.ts';
import { StatusBadge } from '../../../../src/ui/status-badge.tsx';
import { JobChecklistBlock, JobPhotosBlock, JobSummaryBlock, jobFor } from './blocks.tsx';
import { CompleteJobForm } from './complete-job-form.tsx';
import { Card } from './job-cards.tsx';

interface JobPageProps {
  readonly params: Promise<{ id: string }>;
}

export const metadata: Metadata = { title: 'Job' };

export default async function JobPage({ params }: JobPageProps) {
  const { id } = await params;
  const actor = await requireActor();
  const details = await jobFor(id);
  if (details === null) notFound();
  const { job, technician } = details;
  const regionContext = { jobId: job.id };
  // The region's replacement for this organization, if any (one runtime call); our default
  // otherwise, also when the runtime is down.
  const region = await experimentalResolveRegion(eachform, trustedContextFor(actor), {
    region: JOB_MAIN_REGION,
    context: regionContext,
  });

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
          {/* Studio opened here is about this page first: what is on it, adding to it. */}
          <StudioLauncher
            surface="job.details.sidebar"
            page="job page"
            region={JOB_MAIN_REGION}
            context={{ jobId: job.id }}
            className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100"
          />
          {job.status !== 'completed' && <CompleteJobForm jobId={job.id} />}
        </div>
      </div>

      <div className="mt-8 grid gap-6 lg:grid-cols-3">
        {/* EXPERIMENT (E6-x): a replaceable region. Our three cards are its default; an
            organization's replacement may rearrange them beside its own panel. */}
        <div className="space-y-6 lg:col-span-2">
          <EachformRegion
            name={JOB_MAIN_REGION}
            context={regionContext}
            resolution={region}
            blocks={regionBlocks(region, {
              jobSummary: <JobSummaryBlock jobId={job.id} />,
              jobPhotos: <JobPhotosBlock jobId={job.id} />,
              jobChecklist: <JobChecklistBlock jobId={job.id} />,
            })}
            components={fieldOpsComponents}
            regionComponents={fieldOpsRegionComponents}
          >
            <JobSummaryBlock jobId={job.id} />
            <JobPhotosBlock jobId={job.id} />
            <JobChecklistBlock jobId={job.id} />
          </EachformRegion>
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

import type { Metadata } from 'next';
import Link from 'next/link';

import { requireActor } from '../../../src/server/auth/current-actor.ts';
import { getDb } from '../../../src/server/db/client.ts';
import { listJobsForActor } from '../../../src/server/jobs/queries.ts';
import { formatCents, formatDay, kindLabel } from '../../../src/ui/format.ts';
import { StatusBadge } from '../../../src/ui/status-badge.tsx';

export const metadata: Metadata = { title: 'Jobs' };

export default async function JobsPage() {
  const actor = await requireActor();
  const jobs = await listJobsForActor(getDb(), actor);
  return (
    <>
      <h1 className="text-2xl font-semibold">
        {actor.role === 'technician' ? 'My jobs' : 'All jobs'}
      </h1>
      {jobs.length === 0 ? (
        <p className="mt-6 text-slate-600">No jobs yet.</p>
      ) : (
        <div className="mt-6 overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50 text-left text-slate-600">
              <tr>
                <th scope="col" className="px-4 py-3 font-medium">
                  Job
                </th>
                <th scope="col" className="px-4 py-3 font-medium">
                  Customer
                </th>
                <th scope="col" className="px-4 py-3 font-medium">
                  Scheduled
                </th>
                <th scope="col" className="px-4 py-3 font-medium">
                  Type
                </th>
                <th scope="col" className="px-4 py-3 text-right font-medium">
                  Value
                </th>
                <th scope="col" className="px-4 py-3 font-medium">
                  Technician
                </th>
                <th scope="col" className="px-4 py-3 font-medium">
                  Status
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {jobs.map((job) => (
                <tr key={job.id} className="hover:bg-slate-50">
                  <td className="px-4 py-3">
                    <Link
                      href={`/jobs/${job.id}`}
                      className="font-medium text-blue-800 hover:underline"
                    >
                      {job.title}
                    </Link>
                  </td>
                  <td className="px-4 py-3">{job.customerName}</td>
                  <td className="px-4 py-3 whitespace-nowrap">{formatDay(job.scheduledFor)}</td>
                  <td className="px-4 py-3">{kindLabel(job.kind)}</td>
                  <td className="px-4 py-3 text-right tabular-nums">
                    {formatCents(job.valueCents)}
                  </td>
                  <td className="px-4 py-3">{job.technicianName ?? 'Unassigned'}</td>
                  <td className="px-4 py-3">
                    <StatusBadge status={job.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

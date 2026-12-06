import type { ReactNode } from 'react';

import type { EvidenceRecordView } from '../../../../src/server/jobs/queries.ts';
import { formatTimestamp } from '../../../../src/ui/format.ts';

// The job page's card pieces, shared by its blocks (blocks.tsx).

/** A card of the job page. A size container, so its contents fit a half-width region cell. */
export function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="@container rounded-lg border border-slate-200 bg-white p-5">
      <h2 className="mb-3 text-sm font-semibold tracking-wide text-slate-500 uppercase">{title}</h2>
      {children}
    </section>
  );
}

export function EvidenceStatus(props: {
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

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-slate-500">{label}</dt>
      <dd className="mt-0.5 font-medium">{children}</dd>
    </div>
  );
}

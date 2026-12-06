// The customers page: the customers of the jobs a person can see, by name. Pure, over the jobs
// `listJobsForActor` already scoped to them (a technician sees only their own jobs' customers).

export interface CustomerJob {
  readonly customerName: string;
  readonly status: string;
  readonly scheduledFor: string;
}

export interface CustomerSummary {
  readonly name: string;
  readonly jobs: number;
  /** Jobs not completed yet. */
  readonly open: number;
  /** The earliest scheduled day of an open job, if any. */
  readonly next: string | null;
}

export function customersOf(jobs: readonly CustomerJob[]): CustomerSummary[] {
  const byName = new Map<string, { jobs: number; open: number; next: string | null }>();
  for (const job of jobs) {
    const entry = byName.get(job.customerName) ?? { jobs: 0, open: 0, next: null };
    entry.jobs += 1;
    if (job.status !== 'completed') {
      entry.open += 1;
      if (entry.next === null || job.scheduledFor < entry.next) entry.next = job.scheduledFor;
    }
    byName.set(job.customerName, entry);
  }
  return [...byName]
    .map(([name, entry]) => ({ name, jobs: entry.jobs, open: entry.open, next: entry.next }))
    .toSorted((a, b) => a.name.localeCompare(b.name, 'en'));
}

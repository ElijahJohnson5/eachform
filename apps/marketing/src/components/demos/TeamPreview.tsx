import { Flag } from 'lucide-react';
import { useId, useState } from 'react';

import { DEMO_TODAY, formatDate, teamJobs, type TeamJob } from '../../lib/demo-data.ts';

interface PreviewProps {
  readonly announce: (message: string) => void;
}

const VIEWS = [
  { id: 'all', label: 'All open' },
  { id: 'flagged', label: 'Needs handoff' },
  { id: 'today', label: 'Due today' },
] as const;

type View = (typeof VIEWS)[number]['id'];

const EMPTY: Record<View, string> = {
  all: 'The team has no open jobs.',
  flagged: 'Nothing is flagged for handoff. Flag a job when the next shift needs context.',
  today: 'Nothing is due today.',
};

/** Harbor's customer-built team workspace: saved views, handoff flags and notes. */
export function TeamPreview({ announce }: PreviewProps) {
  const [jobs, setJobs] = useState<readonly TeamJob[]>(teamJobs);
  const [view, setView] = useState<View>('all');
  const ids = useId();

  const visible = jobs.filter((job) =>
    view === 'flagged' ? job.flagged : view === 'today' ? job.due === DEMO_TODAY : true,
  );

  function update(id: string, change: Partial<Pick<TeamJob, 'flagged' | 'note'>>) {
    setJobs((current) => current.map((job) => (job.id === id ? { ...job, ...change } : job)));
  }

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-xl font-[640] tracking-[-0.02em]">Install team</h3>
        <fieldset className="flex rounded-md border border-line p-0.5 text-[0.875rem]">
          <legend className="sr-only">View</legend>
          {VIEWS.map((option) => (
            <label
              key={option.id}
              className="cursor-pointer rounded px-2.5 py-1 has-checked:bg-forest has-checked:text-paper has-focus-visible:outline-2 has-focus-visible:outline-forest"
            >
              <input
                type="radio"
                name={`${ids}-view`}
                value={option.id}
                checked={view === option.id}
                onChange={() => {
                  setView(option.id);
                  announce(`Showing ${option.label.toLowerCase()} jobs.`);
                }}
                className="sr-only"
              />
              {option.label}
            </label>
          ))}
        </fieldset>
      </div>

      <ul className="mt-4 space-y-2.5">
        {visible.map((job) => (
          <li key={job.id} className="rounded-lg border border-line p-3 text-[0.9rem]">
            <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
              <div>
                <p>
                  <span className="font-mono text-[0.85rem] text-muted">{job.id}</span>{' '}
                  <span className="font-[600]">{job.title}</span>
                </p>
                <p className="text-muted">
                  {job.site}, {job.technician}, due{' '}
                  {job.due === DEMO_TODAY ? 'today' : formatDate(job.due)}
                </p>
              </div>
              <label
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded px-2 py-1 text-[0.85rem] font-[560] ${
                  job.flagged ? 'bg-warning-soft text-warning' : 'text-muted'
                }`}
              >
                <input
                  type="checkbox"
                  checked={job.flagged}
                  onChange={(event) => {
                    update(job.id, { flagged: event.target.checked });
                    announce(
                      `${job.id} ${event.target.checked ? 'flagged for handoff' : 'no longer flagged'}.`,
                    );
                  }}
                  className="h-4 w-4 accent-forest"
                />
                <Flag aria-hidden="true" size={14} />
                Needs handoff
              </label>
            </div>
            <label htmlFor={`${ids}-${job.id}`} className="mt-2 block text-[0.8rem] text-muted">
              Handoff note
            </label>
            <textarea
              id={`${ids}-${job.id}`}
              value={job.note}
              maxLength={280}
              rows={1}
              placeholder="What the next shift should know"
              onChange={(event) => update(job.id, { note: event.target.value })}
              className="mt-0.5 w-full resize-y rounded-md border border-line bg-paper px-2.5 py-1.5"
            />
          </li>
        ))}
      </ul>
      {visible.length === 0 && (
        <p className="mt-4 rounded-lg border border-dashed border-line px-4 py-6 text-center text-muted">
          {EMPTY[view]}
        </p>
      )}
      <p className="mt-3 text-[0.8rem] text-muted">
        Jobs come from FieldOps, limited to the Installation team. Flags and notes are the feature’s
        own records; here they stay in this browser tab.
      </p>
    </div>
  );
}

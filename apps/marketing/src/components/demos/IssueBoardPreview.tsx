import { ArrowRight } from 'lucide-react';
import { useId, useState } from 'react';

import {
  ISSUE_COLUMNS,
  allowedMoves,
  issues as sampleIssues,
  type Issue,
  type IssueRole,
  type IssueStatus,
} from '../../lib/demo-data.ts';

interface PreviewProps {
  readonly announce: (message: string) => void;
}

const ROLES: readonly { readonly id: IssueRole; readonly label: string }[] = [
  { id: 'supervisor', label: 'Supervisor' },
  { id: 'dispatcher', label: 'Dispatcher' },
];

function columnLabel(status: IssueStatus): string {
  return ISSUE_COLUMNS.find((column) => column.id === status)?.label ?? status;
}

/**
 * Harbor's customer-built issue board: cards grouped by status, moved only by the transitions the
 * viewer is granted (`allowedMoves`), with two summary tiles over the same records. Buttons are
 * the keyboard alternative to dragging, and the only way to move a card here.
 */
export function IssueBoardPreview({ announce }: PreviewProps) {
  const [records, setRecords] = useState<readonly Issue[]>(sampleIssues);
  const [role, setRole] = useState<IssueRole>('supervisor');
  const ids = useId();

  const unresolved = records.filter((issue) => issue.status !== 'resolved');
  const tiles = [
    { label: 'Open issues', value: unresolved.length },
    { label: 'Urgent and not resolved', value: unresolved.filter((issue) => issue.urgent).length },
  ];

  function move(issue: Issue, to: IssueStatus) {
    setRecords((current) =>
      current.map((item) => (item.id === issue.id ? { ...item, status: to } : item)),
    );
    announce(`${issue.summary}: moved to ${columnLabel(to)}.`);
  }

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-xl font-[720] tracking-[-0.02em]">Issues</h3>
        <div className="flex items-center gap-2 text-[0.9rem]">
          <label htmlFor={`${ids}-role`} className="text-graphite">
            Viewing as
          </label>
          <select
            id={`${ids}-role`}
            value={role}
            onChange={(event) => {
              const next = event.target.value === 'dispatcher' ? 'dispatcher' : 'supervisor';
              setRole(next);
              announce(
                next === 'dispatcher'
                  ? 'Viewing as a dispatcher: you can start work, not resolve.'
                  : 'Viewing as a supervisor: you can start work and resolve.',
              );
            }}
            className="rounded-md border border-rule bg-surface px-2 py-1"
          >
            {ROLES.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <dl className="mt-4 grid grid-cols-2 gap-2.5">
        {tiles.map((tile) => (
          <div key={tile.label} className="rounded-lg border border-rule px-3 py-2.5">
            <dt className="text-[0.8rem] text-graphite">{tile.label}</dt>
            <dd className="text-2xl font-[720] tabular-nums">{tile.value}</dd>
          </div>
        ))}
      </dl>

      <div className="mt-4 grid gap-3 md:grid-cols-3">
        {ISSUE_COLUMNS.map((column) => {
          const cards = records.filter((issue) => issue.status === column.id);
          return (
            <section
              key={column.id}
              aria-labelledby={`${ids}-${column.id}`}
              className="rounded-lg bg-paper p-2.5"
            >
              <h4 id={`${ids}-${column.id}`} className="px-1 text-[0.85rem] font-[600]">
                {column.label} <span className="font-[400] text-graphite">({cards.length})</span>
              </h4>
              <ul className="mt-2 space-y-2">
                {cards.map((issue) => {
                  const moves = allowedMoves(issue.status, role);
                  return (
                    <li
                      key={issue.id}
                      className="rounded-md border border-rule bg-surface p-2.5 text-[0.875rem]"
                    >
                      <p className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[0.8rem] text-graphite">{issue.job}</span>
                        {issue.urgent && (
                          <span className="rounded bg-drift-soft px-1.5 py-0.5 text-[0.75rem] font-[560] text-drift">
                            Urgent
                          </span>
                        )}
                      </p>
                      <p className="mt-1 font-[560]">{issue.summary}</p>
                      {moves.map((to) => (
                        <button
                          key={to}
                          type="button"
                          aria-label={`Move “${issue.summary}” to ${columnLabel(to)}`}
                          onClick={() => move(issue, to)}
                          className="mt-2 inline-flex items-center gap-1 rounded border border-rule px-2 py-1 text-[0.8rem] font-[560] text-seal-ink hover:border-seal"
                        >
                          {columnLabel(to)}
                          <ArrowRight aria-hidden="true" size={13} />
                        </button>
                      ))}
                      {moves.length === 0 && issue.status === 'progress' && (
                        <p className="mt-2 text-[0.8rem] text-graphite">
                          Only supervisors resolve.
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
              {cards.length === 0 && (
                <p className="px-1 py-3 text-[0.825rem] text-graphite">No issues here.</p>
              )}
            </section>
          );
        })}
      </div>
      <p className="mt-3 text-[0.8rem] text-graphite">
        Issues are the feature’s own records and jobs come from FieldOps. A card offers only the
        moves its viewer is granted; FieldOps would refuse any other. Here, moves stay in this
        browser tab.
      </p>
    </div>
  );
}

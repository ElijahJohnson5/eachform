import { useId, useState } from 'react';

import {
  daysFromToday,
  equipment as sampleEquipment,
  formatDate,
  type EquipmentRecord,
} from '../../lib/demo-data.ts';

interface PreviewProps {
  readonly announce: (message: string) => void;
}

function dueLabel(isoDate: string): { text: string; urgent: boolean } | null {
  const days = daysFromToday(isoDate);
  if (days < 0) return { text: `${-days} day${days === -1 ? '' : 's'} overdue`, urgent: true };
  if (days === 0) return { text: 'Due today', urgent: true };
  if (days <= 30) return { text: `Due in ${days} day${days === 1 ? '' : 's'}`, urgent: false };
  return null;
}

/** Northwind's customer-built Equipment page: a list, a filter and an editable detail view. */
export function EquipmentPreview({ announce }: PreviewProps) {
  const [records, setRecords] = useState<readonly EquipmentRecord[]>(sampleEquipment);
  const [selectedId, setSelectedId] = useState(sampleEquipment[0]?.id ?? '');
  const [dueSoonOnly, setDueSoonOnly] = useState(false);
  const ids = useId();

  const visible = dueSoonOnly
    ? records.filter((record) => daysFromToday(record.nextService) <= 30)
    : records;
  const selected = records.find((record) => record.id === selectedId);

  function update(id: string, change: Partial<Pick<EquipmentRecord, 'nextService' | 'notes'>>) {
    setRecords((current) =>
      current.map((record) => (record.id === id ? { ...record, ...change } : record)),
    );
  }

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-xl font-[720] tracking-[-0.02em]">Equipment</h3>
        <label className="flex items-center gap-2 text-[0.9rem]">
          <input
            type="checkbox"
            checked={dueSoonOnly}
            onChange={(event) => {
              setDueSoonOnly(event.target.checked);
              announce(
                event.target.checked
                  ? 'Showing equipment due for service within 30 days.'
                  : 'Showing all equipment.',
              );
            }}
            className="h-4 w-4 accent-seal"
          />
          Due for service within 30 days
        </label>
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <div className="overflow-x-auto rounded-lg border border-rule">
          <table className="w-full text-left text-[0.875rem]">
            <caption className="sr-only">
              Equipment records. Choose a serial number to open its details.
            </caption>
            <thead className="bg-paper text-graphite">
              <tr>
                <th scope="col" className="px-3 py-2 font-[560]">
                  Serial
                </th>
                <th scope="col" className="px-3 py-2 font-[560]">
                  Site
                </th>
                <th scope="col" className="px-3 py-2 font-[560]">
                  Next service
                </th>
              </tr>
            </thead>
            <tbody>
              {visible.map((record) => {
                const due = dueLabel(record.nextService);
                const isSelected = record.id === selectedId;
                return (
                  <tr
                    key={record.id}
                    className={`border-t border-sunken ${isSelected ? 'bg-marker-soft' : ''}`}
                  >
                    <td className="px-3 py-2">
                      <button
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() => setSelectedId(record.id)}
                        className="font-mono text-[0.85rem] font-[560] whitespace-nowrap text-seal-ink underline decoration-rule underline-offset-4 hover:decoration-seal"
                      >
                        {record.serial}
                      </button>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">{record.site}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      {formatDate(record.nextService)}
                      {due !== null && (
                        <span
                          className={`mt-0.5 block w-fit rounded px-1.5 py-0.5 text-[0.75rem] ${
                            due.urgent ? 'bg-drift-soft text-drift' : 'bg-sunken text-seal-ink'
                          }`}
                        >
                          {due.text}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
              {visible.length === 0 && (
                <tr>
                  <td colSpan={3} className="px-3 py-6 text-center text-graphite">
                    Nothing is due within 30 days. Clear the filter to see every unit.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {selected !== undefined && (
          <section
            aria-label={`Equipment ${selected.serial}`}
            className="rounded-lg border border-rule p-4 text-[0.9rem]"
          >
            <p className="font-mono text-[0.85rem] text-graphite">{selected.serial}</p>
            <h4 className="mt-0.5 font-[700]">{selected.model}</h4>
            <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
              <dt className="text-graphite">Site</dt>
              <dd>{selected.site}</dd>
              <dt className="text-graphite">Last service</dt>
              <dd>{formatDate(selected.lastService)}</dd>
            </dl>
            <label htmlFor={`${ids}-next`} className="mt-3 block font-[560]">
              Next service
            </label>
            <input
              id={`${ids}-next`}
              type="date"
              value={selected.nextService}
              onChange={(event) => {
                if (event.target.value !== '') {
                  update(selected.id, { nextService: event.target.value });
                }
              }}
              className="mt-1 w-full rounded-md border border-rule bg-surface px-2.5 py-1.5"
            />
            <label htmlFor={`${ids}-notes`} className="mt-3 block font-[560]">
              Notes
            </label>
            <textarea
              id={`${ids}-notes`}
              value={selected.notes}
              maxLength={500}
              rows={2}
              onChange={(event) => update(selected.id, { notes: event.target.value })}
              className="mt-1 w-full rounded-md border border-rule bg-surface px-2.5 py-1.5"
            />
            <p className="mt-3 font-[560]">Service jobs</p>
            {selected.jobs.length === 0 ? (
              <p className="mt-1 text-graphite">No FieldOps jobs linked yet.</p>
            ) : (
              <ul className="mt-1 space-y-1">
                {selected.jobs.map((job) => (
                  <li key={job.id}>
                    <span className="font-mono text-[0.85rem]">{job.id}</span> {job.title}
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-3 text-[0.8rem] text-graphite">
              Edits stay in this browser tab. Job links come from FieldOps and show only jobs the
              viewer may open.
            </p>
          </section>
        )}
      </div>
    </div>
  );
}

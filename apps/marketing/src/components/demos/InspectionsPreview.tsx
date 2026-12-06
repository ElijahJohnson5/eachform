import { Camera, Check } from 'lucide-react';
import { useId, useState } from 'react';

import {
  INSPECTION_CHECKLIST,
  inspectionJobs,
  type ChecklistKey,
  type InspectionJob,
} from '../../lib/demo-data.ts';

interface PreviewProps {
  readonly announce: (message: string) => void;
}

type Checklist = Record<ChecklistKey, boolean>;

const EMPTY_CHECKLIST: Checklist = { panels: false, wiring: false, labels: false };

interface Recorded {
  readonly job: InspectionJob;
  readonly complete: boolean;
}

/**
 * Ridgeline's customer-built Inspections page: commercial jobs still waiting for an inspection,
 * and a checklist that records it through FieldOps's own action. There is no completion rule:
 * Studio can't add one, and the page says so.
 */
export function InspectionsPreview({ announce }: PreviewProps) {
  const [waiting, setWaiting] = useState<readonly InspectionJob[]>(inspectionJobs);
  const [recorded, setRecorded] = useState<readonly Recorded[]>([]);
  const [selectedId, setSelectedId] = useState(inspectionJobs[0]?.id ?? '');
  const [checklist, setChecklist] = useState<Checklist>(EMPTY_CHECKLIST);
  const ids = useId();

  const selected = waiting.find((job) => job.id === selectedId);

  function select(job: InspectionJob) {
    setSelectedId(job.id);
    setChecklist(EMPTY_CHECKLIST);
  }

  function record(job: InspectionJob) {
    const complete = Object.values(checklist).every(Boolean);
    const rest = waiting.filter((item) => item.id !== job.id);
    setWaiting(rest);
    setRecorded((current) => [...current, { job, complete }]);
    setSelectedId(rest[0]?.id ?? '');
    setChecklist(EMPTY_CHECKLIST);
    announce(`Inspection for ${job.id} recorded in FieldOps (simulated).`);
  }

  return (
    <div>
      <h3 className="text-xl font-[720] tracking-[-0.02em]">Inspections</h3>

      <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <section aria-labelledby={`${ids}-waiting`} className="text-[0.9rem]">
          <h4 id={`${ids}-waiting`} className="font-[600]">
            Waiting for an inspection{' '}
            <span className="font-[400] text-graphite">({waiting.length})</span>
          </h4>
          <ul className="mt-2 space-y-2">
            {waiting.map((job) => {
              const isSelected = job.id === selectedId;
              return (
                <li key={job.id}>
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => select(job)}
                    className={`w-full rounded-lg border p-2.5 text-left ${
                      isSelected ? 'border-seal bg-marker-soft' : 'border-rule hover:border-seal'
                    }`}
                  >
                    <span className="font-mono text-[0.8rem] text-graphite">{job.id}</span>{' '}
                    <span className="font-[560]">{job.title}</span>
                    <span className="block text-graphite">{job.customer}</span>
                  </button>
                </li>
              );
            })}
          </ul>
          {waiting.length === 0 && (
            <p className="mt-2 rounded-lg border border-dashed border-rule px-4 py-5 text-center text-graphite">
              No commercial jobs are waiting for an inspection.
            </p>
          )}
          {recorded.length > 0 && (
            <>
              <h4 className="mt-4 font-[600]">Recorded in FieldOps</h4>
              <ul className="mt-1.5 space-y-1">
                {recorded.map(({ job, complete }) => (
                  <li key={job.id} className="flex items-center gap-2">
                    <Check aria-hidden="true" size={15} className="text-seal-ink" />
                    <span className="font-mono text-[0.8rem] text-graphite">{job.id}</span>
                    {complete ? 'Checklist complete' : 'Checklist incomplete'}
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>

        {selected !== undefined && (
          <section
            aria-label={`Inspection for ${selected.id}`}
            className="rounded-lg border border-rule p-4 text-[0.9rem]"
          >
            <p className="font-mono text-[0.85rem] text-graphite">{selected.id}</p>
            <h4 className="mt-0.5 font-[700]">{selected.title}</h4>
            <p className="mt-2 flex items-center gap-2 text-graphite">
              <Camera aria-hidden="true" size={16} />
              {selected.verifiedPhotos} verified photo{selected.verifiedPhotos === 1 ? '' : 's'},
              from FieldOps
            </p>
            <fieldset className="mt-3">
              <legend className="font-[560]">Inspection checklist</legend>
              <div className="mt-1 space-y-1">
                {INSPECTION_CHECKLIST.map((item) => (
                  <label key={item.key} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={checklist[item.key]}
                      onChange={(event) =>
                        setChecklist({ ...checklist, [item.key]: event.target.checked })
                      }
                      className="h-4 w-4 accent-seal"
                    />
                    {item.label}
                  </label>
                ))}
              </div>
            </fieldset>
            <button type="button" onClick={() => record(selected)} className="btn btn-primary mt-4">
              Record inspection
            </button>
            <p className="mt-3 text-[0.8rem] text-graphite">
              Recording calls FieldOps’s own action, which checks the user may inspect this job.
              Photo verification stays in FieldOps.
            </p>
          </section>
        )}
      </div>
      <p className="mt-4 rounded-lg border border-dashed border-rule px-3 py-2.5 text-[0.85rem] text-graphite">
        Completing a job still works as it does today. Studio can’t add a rule that blocks it;
        FieldOps can add one at its completion hook.
      </p>
    </div>
  );
}

import { Camera, Check } from 'lucide-react';
import { useId, useState } from 'react';

import {
  APPROVAL_THRESHOLD_DOLLARS,
  REQUIRED_VERIFIED_PHOTOS,
  complianceProblems,
  initialCompliance,
  type ComplianceState,
} from '../../lib/demo-data.ts';

interface PreviewProps {
  readonly announce: (message: string) => void;
}

type Outcome =
  | { readonly kind: 'completed' }
  | { readonly kind: 'blocked'; readonly problems: string[] };

const CHECKLIST = [
  { key: 'panels', label: 'Panels secured' },
  { key: 'wiring', label: 'Wiring checked' },
  { key: 'labels', label: 'Labels applied' },
] as const;

const money = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
});

/**
 * Ridgeline's job page: FieldOps's own job details and Complete button, with the customer-built
 * compliance panel and rule. The rule is the deterministic `complianceProblems`.
 */
export function CompliancePreview({ announce }: PreviewProps) {
  const [state, setState] = useState<ComplianceState>(initialCompliance);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const ids = useId();

  const verified = state.photos.filter((photo) => photo.verified).length;
  const checklistDone = Object.values(state.checklist).every(Boolean);
  const ruleApplies = state.kind === 'commercial';
  const approvalApplies = ruleApplies && state.valueDollars > APPROVAL_THRESHOLD_DOLLARS;

  function change(next: ComplianceState) {
    setState(next);
    setOutcome(null);
  }

  function complete() {
    const problems = complianceProblems(state);
    if (problems.length === 0) {
      setOutcome({ kind: 'completed' });
      announce('Job J-2207 completed (simulated).');
    } else {
      setOutcome({ kind: 'blocked', problems });
      announce(`Completion blocked. ${problems.join(' ')}`);
    }
  }

  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
      {/* FieldOps's own job page. */}
      <div className="text-[0.9rem]">
        <p className="text-muted">Jobs / J-2207</p>
        <h3 className="mt-0.5 text-xl font-[640] tracking-[-0.02em]">Rooftop array, 48 panels</h3>
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
          <dt className="text-muted">Customer</dt>
          <dd>Cedar Point Storage</dd>
          <dt className="text-muted">Status</dt>
          <dd>{outcome?.kind === 'completed' ? 'Completed' : 'In progress'}</dd>
        </dl>

        <fieldset className="mt-4 rounded-lg border border-dashed border-line p-3">
          <legend className="px-1 text-[0.8rem] text-muted">Try another job</legend>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor={`${ids}-kind`} className="block font-[560]">
                Job type
              </label>
              <select
                id={`${ids}-kind`}
                value={state.kind}
                onChange={(event) =>
                  change({
                    ...state,
                    kind: event.target.value === 'standard' ? 'standard' : 'commercial',
                  })
                }
                className="mt-1 w-full rounded-md border border-line bg-paper px-2 py-1.5"
              >
                <option value="commercial">Commercial</option>
                <option value="standard">Standard</option>
              </select>
            </div>
            <div>
              <label htmlFor={`${ids}-value`} className="block font-[560]">
                Value (USD)
              </label>
              <input
                id={`${ids}-value`}
                type="number"
                inputMode="numeric"
                min={0}
                max={1_000_000}
                step={100}
                value={state.valueDollars}
                onChange={(event) => {
                  const value = Number(event.target.value);
                  if (Number.isFinite(value) && value >= 0 && value <= 1_000_000) {
                    change({ ...state, valueDollars: value });
                  }
                }}
                className="mt-1 w-full rounded-md border border-line bg-paper px-2 py-1.5"
              />
            </div>
          </div>
        </fieldset>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          {outcome?.kind === 'completed' ? (
            <button type="button" onClick={() => change(state)} className="btn btn-secondary">
              Reopen job
            </button>
          ) : (
            <button type="button" onClick={complete} className="btn btn-primary">
              Complete job
            </button>
          )}
        </div>

        {outcome !== null && (
          <div
            className={`mt-3 rounded-lg px-3 py-2.5 ${
              outcome.kind === 'completed'
                ? 'bg-mist text-forest-deep'
                : 'bg-danger-soft text-danger'
            }`}
          >
            {outcome.kind === 'completed' ? (
              <p className="font-[560]">Job completed (simulated).</p>
            ) : (
              <>
                <p className="font-[600]">FieldOps didn’t complete the job:</p>
                <ul className="mt-1 list-disc pl-5">
                  {outcome.problems.map((problem) => (
                    <li key={problem}>{problem}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
      </div>

      {/* Customer-built panel. */}
      <section
        aria-labelledby={`${ids}-panel`}
        className="built-by-customer rounded-lg p-4 text-[0.9rem]"
      >
        <h4 id={`${ids}-panel`} className="font-[620]">
          Installation compliance
        </h4>
        <p className="mt-0.5 text-[0.85rem] text-muted">
          {ruleApplies
            ? approvalApplies
              ? `Commercial job over ${money.format(APPROVAL_THRESHOLD_DOLLARS)}: checklist, ${REQUIRED_VERIFIED_PHOTOS} verified photos and supervisor approval.`
              : `Commercial job: checklist and ${REQUIRED_VERIFIED_PHOTOS} verified photos.`
            : 'Standard job: nothing extra is required.'}
        </p>

        <fieldset className="mt-3">
          <legend className="font-[560]">
            Inspection checklist{' '}
            <span className="font-[400] text-muted">
              {checklistDone ? '(complete)' : '(incomplete)'}
            </span>
          </legend>
          <div className="mt-1 space-y-1">
            {CHECKLIST.map((item) => (
              <label key={item.key} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={state.checklist[item.key]}
                  onChange={(event) =>
                    change({
                      ...state,
                      checklist: { ...state.checklist, [item.key]: event.target.checked },
                    })
                  }
                  className="h-4 w-4 accent-forest"
                />
                {item.label}
              </label>
            ))}
          </div>
        </fieldset>

        <p className="mt-4 font-[560]">
          Photos{' '}
          <span className="font-[400] text-muted">
            ({verified} of {REQUIRED_VERIFIED_PHOTOS} verified)
          </span>
        </p>
        <ul className="mt-1.5 grid grid-cols-2 gap-2">
          {state.photos.map((photo) => (
            <li key={photo.id} className="rounded-md bg-paper p-2">
              <div
                aria-hidden="true"
                className="grid h-12 place-items-center rounded bg-mist text-muted"
              >
                <Camera size={18} />
              </div>
              <p className="mt-1.5 text-[0.85rem]">{photo.label}</p>
              <button
                type="button"
                aria-pressed={photo.verified}
                aria-label={`${photo.label} photo verified`}
                onClick={() =>
                  change({
                    ...state,
                    photos: state.photos.map((item) =>
                      item.id === photo.id ? { ...item, verified: !item.verified } : item,
                    ),
                  })
                }
                className={`mt-1 inline-flex w-full items-center justify-center gap-1 rounded px-2 py-1 text-[0.8rem] font-[560] ${
                  photo.verified
                    ? 'bg-forest text-paper'
                    : 'border border-line text-muted hover:border-forest'
                }`}
              >
                {photo.verified && <Check aria-hidden="true" size={14} />}
                {photo.verified ? 'Verified' : 'Not verified'}
              </button>
            </li>
          ))}
        </ul>

        <label className="mt-4 flex items-center gap-2">
          <input
            type="checkbox"
            checked={state.supervisorApproved}
            onChange={(event) => change({ ...state, supervisorApproved: event.target.checked })}
            className="h-4 w-4 accent-forest"
          />
          <span>
            Supervisor approved{' '}
            {!approvalApplies && <span className="text-muted">(not needed for this job)</span>}
          </span>
        </label>
        <p className="mt-3 text-[0.8rem] text-muted">
          Simulated evidence. In a real integration, verified photos and approvals come from
          FieldOps’s own records, and FieldOps runs the rule when a job is completed.
        </p>
      </section>
    </div>
  );
}

import { Check, CircleSlash, Clock } from 'lucide-react';

import type { Scenario, Stage } from '../../lib/demo-data.ts';

interface StudioPanelProps {
  readonly scenario: Scenario;
  readonly stage: Stage;
  readonly onPublish: () => void;
  readonly className?: string;
}

/**
 * Eachform Studio as it sits inside the host app: the customer's request, what was clarified,
 * the proposed feature, anything Studio can't build, and the publish step with the provider's
 * policy outcome. The conversation is fixed text, shown as a transcript rather than an input,
 * because nothing here is generated.
 */
export function StudioPanel({ scenario, stage, onPublish, className = '' }: StudioPanelProps) {
  const firstName = scenario.requester.split(',')[0] ?? scenario.requester;
  return (
    <section aria-label="Eachform Studio (scripted)" className={`bg-paper ${className}`}>
      <div className="flex items-center justify-between gap-3 border-b border-sunken px-4 py-3">
        <h3 className="text-[0.95rem] font-[700]">Studio</h3>
        <span className="text-[0.8rem] text-graphite">Scripted conversation</span>
      </div>

      <ol className="space-y-4 p-4 text-[0.9rem]">
        <li>
          <p className="text-[0.8rem] font-[560] text-graphite">{firstName}</p>
          <p className="mt-1 rounded-lg rounded-tl-sm bg-ink px-3 py-2.5 text-surface">
            {scenario.request}
          </p>
        </li>
        <li>
          <p className="text-[0.8rem] font-[560] text-graphite">Studio</p>
          <div className="mt-1 space-y-3 rounded-lg rounded-tl-sm border border-rule bg-surface px-3 py-2.5">
            <p>{scenario.clarification}</p>
            <div>
              <p className="font-[600]">Proposed feature</p>
              <dl className="mt-1.5 space-y-2">
                {scenario.outline.map((group) => (
                  <div key={group.heading}>
                    <dt className="text-[0.8rem] font-[560] text-graphite">{group.heading}</dt>
                    {group.items.map((item) => (
                      <dd key={item} className="mt-0.5 flex gap-2">
                        <span
                          aria-hidden="true"
                          className="mt-[0.55em] h-1.5 w-1.5 shrink-0 rounded-full bg-marker"
                        />
                        <span>{item}</span>
                      </dd>
                    ))}
                  </div>
                ))}
              </dl>
            </div>
            {scenario.declined !== undefined && (
              <div className="flex gap-2 rounded-md bg-drift-soft px-2.5 py-2 text-drift">
                <CircleSlash aria-hidden="true" size={16} className="mt-0.5 shrink-0" />
                <p>
                  <span className="font-[600]">Not in this draft. </span>
                  {scenario.declined}
                </p>
              </div>
            )}
            <div>
              <p className="text-[0.8rem] font-[560] text-graphite">
                Uses what FieldOps already exposes
              </p>
              <ul className="mt-1 flex flex-wrap gap-1.5">
                {scenario.capabilities.map((capability) => (
                  <li
                    key={capability}
                    className="rounded border border-rule bg-paper px-1.5 py-0.5 font-mono text-[0.75rem]"
                  >
                    {capability}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </li>
      </ol>

      <div className="border-t border-sunken p-4">
        <p className="mb-3 text-[0.85rem] text-graphite">{scenario.policy.reason}</p>
        {stage === 'published' ? (
          <p className="flex items-center gap-2 text-[0.9rem] font-[560] text-seal-ink">
            {scenario.policy.kind === 'live' ? (
              <Check aria-hidden="true" size={18} />
            ) : (
              <Clock aria-hidden="true" size={18} />
            )}
            {scenario.policy.kind === 'live'
              ? 'Live (simulated)'
              : 'Sent to FieldOps for review (simulated)'}
          </p>
        ) : (
          <button
            type="button"
            onClick={onPublish}
            disabled={stage === 'publishing'}
            className="btn btn-primary w-full justify-center disabled:cursor-progress disabled:opacity-75"
          >
            {stage === 'publishing' ? 'Publishing…' : `Publish to ${scenario.tenant}`}
          </button>
        )}
        <p className="mt-2 text-[0.8rem] text-graphite">
          Simulated. Publishing here only changes this page.
        </p>
      </div>
    </section>
  );
}

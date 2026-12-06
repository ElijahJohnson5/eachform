'use client';

// History's list of the times a feature was turned off and on again (ADR-0043), newest first: who
// did it (the organization's admins in Studio, or the provider) and when.

import type { ReactNode } from 'react';

import { formatWhen } from './format.ts';
import { useStudioSession } from './session.tsx';
import type { FeatureState, FeatureSwitch } from './types.ts';

/** Who did it and when: "By your organization in Studio, on Dec 6, 2026.", or "By FieldOps, on …". */
export function switchText(change: FeatureSwitch, provider: string): string {
  const who = change.by === 'tenant' ? 'By your organization in Studio' : `By ${provider}`;
  const when = formatWhen(change.at);
  return `${who}${when ? `, on ${when}` : ''}.`;
}

export function Switches({ feature }: { readonly feature: FeatureState }): ReactNode {
  const { words } = useStudioSession();
  const switches = feature.switches ?? [];
  if (switches.length === 0) return null;
  return (
    <section className="ef-section" aria-label="Turned off and on">
      <h3 className="ef-section__title">Turned off and on</h3>
      <ol className="ef-timeline">
        {switches.map((change) => (
          <li
            key={`${change.state}:${change.at}`}
            className={`ef-timeline__item ef-timeline__item--${change.state === 'disabled' ? 'off' : 'on'}`}
            data-testid="switch"
            data-state={change.state}
          >
            <span className="ef-timeline__dot" aria-hidden="true" />
            <div className="ef-timeline__main">
              <p className="ef-timeline__title">
                {change.state === 'disabled' ? 'Turned off' : 'Turned on again'}
              </p>
              <p className="ef-row__meta">{switchText(change, words.provider)}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

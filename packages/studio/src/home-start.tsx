'use client';

// Home's ways to start something the organization doesn't have yet (ADR-0033): a blank sheet for a
// feature of its own, and the provider's templates, each saying what it is and what it adds.
// "Use this template" opens the offered revision; publishing it goes through the provider's
// publish policy like any other change.

import { useId } from 'react';
import type { ReactNode } from 'react';

import { featureName, templateAdds } from './format.ts';
import { useStudioSession } from './session.tsx';
import type { FeatureState } from './types.ts';

/** The blank sheet: starting a new feature moves to the prompt, set to "Something new". */
export function StartCard({ onStart }: { readonly onStart: () => void }): ReactNode {
  const id = useId();
  return (
    <section className="ef-start" aria-labelledby={id} data-testid="studio-start-new">
      <div className="ef-start__text">
        <h2 id={id} className="ef-start__title">
          Start something new
        </h2>
        <p className="ef-start__lead">
          Describe a page or a list your team needs. Studio drafts it as a feature of your own, that
          only your organization has, and you can change it at any time.
        </p>
      </div>
      <button type="button" className="ef-button" onClick={onStart}>
        Describe what you need
      </button>
    </section>
  );
}

function TemplateTile({ feature }: { readonly feature: FeatureState }): ReactNode {
  const { navigate, words } = useStudioSession();
  const offer = feature.offers.findLast((candidate) => !candidate.origin);
  if (!offer) return null;
  const name = featureName(feature.feature, feature.name);
  const template = offer.template ?? null;
  const adds = template ? templateAdds(template) : [];
  return (
    <li className="ef-tile" data-testid={`template-${feature.feature}`}>
      <h3 className="ef-tile__title">{name}</h3>
      <p className="ef-tile__meta">
        From {words.provider}, version {offer.version}
      </p>
      {template?.description ? <p className="ef-tile__text">{template.description}</p> : null}
      {adds.length > 0 ? (
        <ul className="ef-tile__adds" aria-label={`What ${name} adds`}>
          {adds.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : null}
      <button
        type="button"
        className="ef-button ef-tile__action"
        aria-label={`Use the ${name} template`}
        onClick={() => navigate({ name: 'offer', feature: feature.feature, offer: offer.id })}
      >
        Use this template
      </button>
    </li>
  );
}

export function Templates({ features }: { readonly features: readonly FeatureState[] }): ReactNode {
  const { words, bootstrap } = useStudioSession();
  const id = useId();
  return (
    <section className="ef-section" aria-labelledby={id}>
      <div className="ef-section__head">
        <h2 id={id} className="ef-section__title">
          Start from a template
        </h2>
        <p className="ef-hint">
          Ready-made features from {words.provider}. Preview one with sample data, then use it as it
          is{bootstrap.canDraft ? ' or change it in Studio' : ''}.
        </p>
      </div>
      <ul className="ef-tiles">
        {features.map((feature) => (
          <TemplateTile key={feature.feature} feature={feature} />
        ))}
      </ul>
    </section>
  );
}

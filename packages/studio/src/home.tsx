'use client';

// Home: say what to change, then the organization's customizations and the provider's templates.
// The prompt starts a conversation on an installed feature; "Create something new" (E3-c) joins
// the same picker as its first choice, so Home keeps this shape.

import { useId, useState } from 'react';
import type { ReactNode } from 'react';

import { compareVersions, featureName, formatWhen } from './format.ts';
import { canAuthor, useStudioSession } from './session.tsx';
import type { StudioSession } from './session.tsx';
import { featureStatus } from './status.ts';
import { rememberedConversation } from './storage.ts';
import type { FeatureOffer, FeatureState } from './types.ts';
import { Busy, Icon, StatusPill } from './ui.tsx';

const MAX_MESSAGE = 2000;

function isCustomization(feature: FeatureState): boolean {
  return feature.active !== null || feature.requests.length > 0;
}

/** The provider's newest offer above the version the organization runs. */
export function newerOffer(feature: FeatureState): FeatureOffer | undefined {
  const active = feature.active;
  if (!active) return undefined;
  return feature.offers
    .filter((offer) => !offer.origin && compareVersions(offer.version, active.version) > 0)
    .toSorted((a, b) => compareVersions(a.version, b.version))
    .at(-1);
}

function Prompt({ features }: { readonly features: readonly string[] }): ReactNode {
  const { navigate } = useStudioSession();
  const promptId = useId();
  const featureId = useId();
  const [text, setText] = useState('');
  const [feature, setFeature] = useState(features[0] ?? '');
  const ready = text.trim() !== '' && feature !== '';
  return (
    <form
      className="ef-prompt"
      data-testid="studio-prompt"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) navigate({ name: 'editor', feature, conversation: null, prompt: text.trim() });
      }}
    >
      <label htmlFor={promptId} className="ef-prompt__label" data-screen-heading tabIndex={-1}>
        What do you want to change?
      </label>
      <div className="ef-prompt__box">
        <textarea
          id={promptId}
          className="ef-prompt__input"
          rows={3}
          maxLength={MAX_MESSAGE}
          placeholder="Describe it the way you would to a colleague, for example: add a page that lists equipment out of service."
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <div className="ef-prompt__row">
          <label htmlFor={featureId} className="ef-prompt__in">
            In
          </label>
          <select
            id={featureId}
            className="ef-select"
            value={feature}
            onChange={(event) => setFeature(event.target.value)}
          >
            {features.map((candidate) => (
              <option key={candidate} value={candidate}>
                {featureName(candidate)}
              </option>
            ))}
          </select>
          <button type="submit" className="ef-button ef-button--primary" disabled={!ready}>
            Start
          </button>
        </div>
      </div>
      <p className="ef-hint">
        Studio drafts the change and shows it with sample data. Nothing changes for your team until
        you publish.
      </p>
    </form>
  );
}

function lastChange(feature: FeatureState, session: StudioSession): string {
  const { provider } = session.words;
  const current = feature.history.find((revision) => revision.current);
  const origin = feature.active?.origin
    ? `from your Studio draft ${feature.active.origin.draftVersion}`
    : `from ${provider}`;
  const since = formatWhen(current?.since);
  if (!feature.active) {
    const asked = formatWhen(feature.requests[0]?.requestedAt);
    return asked ? `Requested ${asked}.` : 'Requested.';
  }
  return `Version ${feature.active.version}, ${origin}${since ? `. Since ${since}` : ''}.`;
}

function CustomizationRow({ feature }: { readonly feature: FeatureState }): ReactNode {
  const session = useStudioSession();
  const { navigate, words, client } = session;
  const name = featureName(feature.feature);
  const status = featureStatus(feature, words);
  const update = feature.active ? newerOffer(feature) : undefined;
  const authorable = feature.active !== null && canAuthor(session, feature.feature);
  const resume = authorable ? rememberedConversation(client.instance, feature.feature) : null;
  return (
    <li className="ef-row" data-testid={`customization-${feature.feature}`}>
      <div className="ef-row__main">
        <h3 className="ef-row__title">{name}</h3>
        <p className="ef-row__meta">{lastChange(feature, session)}</p>
        {resume ? <p className="ef-row__note">You have a draft in progress.</p> : null}
      </div>
      <div className="ef-row__status">
        <StatusPill status={status} state={feature.requests[0]?.state} />
      </div>
      <div className="ef-row__actions">
        {authorable ? (
          <button
            type="button"
            className="ef-button"
            aria-label={`${resume ? 'Continue changing' : 'Change'} ${name}`}
            onClick={() =>
              navigate({
                name: 'editor',
                feature: feature.feature,
                conversation: resume,
                prompt: null,
              })
            }
          >
            {resume ? 'Continue' : 'Change'}
          </button>
        ) : null}
        {update ? (
          <button
            type="button"
            className="ef-button"
            aria-label={`See the ${name} update`}
            onClick={() => navigate({ name: 'offer', feature: feature.feature, offer: update.id })}
          >
            Update available
          </button>
        ) : null}
        {feature.history.length > 0 ? (
          <button
            type="button"
            className="ef-button ef-button--quiet"
            aria-label={`History of ${name}`}
            onClick={() => navigate({ name: 'history', feature: feature.feature })}
          >
            <Icon name="clock" />
            History
          </button>
        ) : null}
      </div>
    </li>
  );
}

function TemplateTile({ feature }: { readonly feature: FeatureState }): ReactNode {
  const { navigate } = useStudioSession();
  const offer = feature.offers.findLast((candidate) => !candidate.origin);
  if (!offer) return null;
  const name = featureName(feature.feature);
  return (
    <li className="ef-tile" data-testid={`template-${feature.feature}`}>
      <h3 className="ef-tile__title">{name}</h3>
      <p className="ef-tile__meta">Version {offer.version}</p>
      <button
        type="button"
        className="ef-button"
        aria-label={`Preview the ${name} template`}
        onClick={() => navigate({ name: 'offer', feature: feature.feature, offer: offer.id })}
      >
        Preview
      </button>
    </li>
  );
}

export function Home(): ReactNode {
  const session = useStudioSession();
  const uid = useId();
  const { features, featuresProblem, refresh, words } = session;
  if (features === null) {
    return featuresProblem ? (
      <div className="ef-notice ef-notice--danger" role="alert" data-testid="studio-problem">
        <p>{featuresProblem}</p>
        <button type="button" className="ef-button" onClick={() => void refresh()}>
          Try again
        </button>
      </div>
    ) : (
      <div className="ef-state">
        <Busy label="Loading your customizations…" />
      </div>
    );
  }
  const customizations = features.filter(isCustomization);
  const templates = features.filter(
    (feature) => !isCustomization(feature) && feature.offers.some((offer) => !offer.origin),
  );
  const authorable = features
    .filter((feature) => feature.active?.state === 'enabled' && canAuthor(session, feature.feature))
    .map((feature) => feature.feature);
  return (
    <div className="ef-home" data-testid="studio-home">
      {authorable.length > 0 ? <Prompt features={authorable} /> : null}
      {featuresProblem ? (
        <p className="ef-notice ef-notice--danger" role="alert" data-testid="studio-problem">
          {featuresProblem}
        </p>
      ) : null}
      <section className="ef-section" aria-labelledby={`${uid}-customizations`}>
        <h2
          id={`${uid}-customizations`}
          className="ef-section__title"
          {...(authorable.length > 0 ? {} : { 'data-screen-heading': true, tabIndex: -1 })}
        >
          Your customizations
        </h2>
        {customizations.length === 0 ? (
          <p className="ef-empty">
            Nothing is customized yet.
            {templates.length > 0 ? ' Start from a template below.' : ''}
          </p>
        ) : (
          <ul className="ef-rows">
            {customizations.map((feature) => (
              <CustomizationRow key={feature.feature} feature={feature} />
            ))}
          </ul>
        )}
      </section>
      {templates.length > 0 ? (
        <section className="ef-section" aria-labelledby={`${uid}-templates`}>
          <h2 id={`${uid}-templates`} className="ef-section__title">
            Templates from {words.provider}
          </h2>
          <ul className="ef-tiles">
            {templates.map((feature) => (
              <TemplateTile key={feature.feature} feature={feature} />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

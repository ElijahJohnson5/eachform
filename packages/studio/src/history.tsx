'use client';

// History: the versions this organization ran, newest first, as a timeline with where each came
// from and since when, the requests still under way, and Restore for an earlier version. A
// restore changes how the feature works, never the records the team entered.

import { useState } from 'react';
import type { ReactNode } from 'react';

import { featureName, formatWhen } from './format.ts';
import { readPublication } from './read.ts';
import { problemText, studioRequest } from './request.ts';
import { useStudioSession } from './session.tsx';
import { featureStatus, isOff, isPending, publicationStatus } from './status.ts';
import { Switches } from './switches.tsx';
import { SwitchButton } from './turn-off.tsx';
import type { FeatureRevision, FeatureState } from './types.ts';
import { Busy, Dialog, Icon, StatusPill, TechnicalDetails } from './ui.tsx';

function originText(
  revision: { readonly origin?: FeatureRevision['origin'] },
  provider: string,
): string {
  return revision.origin
    ? `Published from your Studio draft ${revision.origin.draftVersion}.`
    : `A version from ${provider}.`;
}

function RestoreDialog({
  feature,
  revision,
  onClose,
}: {
  readonly feature: FeatureState;
  readonly revision: FeatureRevision;
  readonly onClose: () => void;
}): ReactNode {
  const { client, refresh, fail, words } = useStudioSession();
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const name = featureName(feature.feature, feature.name);
  const restore = async () => {
    setSending(true);
    setProblem(null);
    try {
      await studioRequest(client, `features/${feature.feature}/rollback`, 'POST', readPublication, {
        body: {
          targetArtifactDigest: revision.artifactDigest,
          expectedArtifactDigest: feature.active?.artifactDigest ?? '',
        },
      });
      await refresh();
      onClose();
    } catch (error) {
      fail(error);
      setProblem(problemText(error));
    } finally {
      setSending(false);
    }
  };
  return (
    <Dialog
      title={`Restore version ${revision.version}?`}
      onClose={onClose}
      testId="restore-dialog"
      footer={
        <>
          <button type="button" className="ef-button" onClick={onClose}>
            Keep the current version
          </button>
          <button
            type="button"
            className="ef-button ef-button--primary"
            aria-disabled={sending || undefined}
            onClick={() => {
              if (!sending) void restore();
            }}
          >
            {sending ? 'Restoring…' : `Restore ${revision.version}`}
          </button>
        </>
      }
    >
      <p>
        Your team goes back to {name} {revision.version}. {originText(revision, words.provider)}
      </p>
      <p className="ef-kept">
        <Icon name="check" />
        <span>
          Your data is kept. Restoring changes how {name} works, not the records your team entered.
        </span>
      </p>
      <p className="ef-hint">{words.provider}’s rules decide whether it goes live right away.</p>
      {problem ? (
        <p className="ef-notice ef-notice--danger" role="alert" data-testid="studio-problem">
          {problem}
        </p>
      ) : null}
    </Dialog>
  );
}

export function History({ feature }: { readonly feature: string }): ReactNode {
  const { features, navigate, words } = useStudioSession();
  const [restoring, setRestoring] = useState<FeatureRevision | null>(null);
  const state = features?.find((candidate) => candidate.feature === feature);
  const name = featureName(feature, state?.name);
  const pending = state ? isPending(state) : false;
  // Versions the provider offers that this organization never ran (those have Restore below),
  // newest first; builds of Studio drafts are not offers to pick from.
  const available =
    state?.offers
      .filter(
        (offer) =>
          !offer.origin &&
          !state.history.some((revision) => revision.artifactDigest === offer.artifactDigest),
      )
      .toReversed() ?? [];
  // Requests still under way, or that ended without going live (the outcome is worth reading).
  const underWay =
    state?.requests.filter(
      (request) => !['none', 'live'].includes(publicationStatus(request, words).kind),
    ) ?? [];

  return (
    <div className="ef-history" data-testid="studio-history">
      <div className="ef-editor__bar">
        <button
          type="button"
          className="ef-icon-button"
          aria-label="All customizations"
          onClick={() => navigate({ name: 'home' })}
        >
          <Icon name="back" />
        </button>
        <h2 className="ef-editor__name" data-screen-heading tabIndex={-1}>
          History of {name}
        </h2>
        <div className="ef-editor__status" aria-live="polite">
          {state ? (
            <StatusPill status={featureStatus(state, words)} state={state.requests[0]?.state} />
          ) : null}
          {state ? <SwitchButton feature={state} /> : null}
        </div>
      </div>
      {state === undefined ? (
        <div className="ef-state">
          <Busy label="Loading the history…" />
        </div>
      ) : (
        <div className="ef-history__body">
          {isOff(state) ? (
            <p className="ef-offline" data-testid="studio-off">
              {featureStatus(state, words).sentence}
            </p>
          ) : null}
          {underWay.length > 0 ? (
            <section className="ef-section" aria-label="Requests">
              <h3 className="ef-section__title">Requests</h3>
              <ul className="ef-rows">
                {underWay.slice(0, 3).map((request) => {
                  const status = publicationStatus(request, words);
                  const asked = formatWhen(request.requestedAt);
                  return (
                    <li
                      key={request.id}
                      className="ef-row"
                      data-testid="publication"
                      data-state={request.state}
                    >
                      <div className="ef-row__main">
                        <p className="ef-row__title">
                          {request.kind === 'rollback' ? 'Restore' : 'Publish'} version{' '}
                          {request.version}
                        </p>
                        <p className="ef-row__meta">{status.sentence}</p>
                        {status.detail ? <p className="ef-row__meta">{status.detail}</p> : null}
                        {status.alternative ? (
                          <p className="ef-row__meta">{status.alternative}</p>
                        ) : null}
                        {asked ? <p className="ef-row__meta">Requested {asked}.</p> : null}
                      </div>
                      <div className="ef-row__status">
                        <StatusPill status={status} state={request.state} />
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}
          {available.length > 0 ? (
            <section className="ef-section" aria-label={`Available from ${words.provider}`}>
              <h3 className="ef-section__title">Available from {words.provider}</h3>
              <ul className="ef-rows">
                {available.map((offer) => {
                  const offered = formatWhen(offer.offeredAt);
                  return (
                    <li key={offer.id} className="ef-row" data-testid="available-version">
                      <div className="ef-row__main">
                        <p className="ef-row__title">Version {offer.version}</p>
                        {offered ? <p className="ef-row__meta">Offered {offered}.</p> : null}
                      </div>
                      <div className="ef-row__actions">
                        <button
                          type="button"
                          className="ef-button"
                          onClick={() => navigate({ name: 'offer', feature, offer: offer.id })}
                        >
                          Preview {offer.version}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}
          <section className="ef-section" aria-label="Versions">
            <h3 className="ef-section__title">Versions</h3>
            {state.history.length === 0 ? (
              <p className="ef-empty">Your team hasn’t run a version of {name} yet.</p>
            ) : (
              <ol className="ef-timeline">
                {state.history.map((revision) => {
                  const since = formatWhen(revision.since);
                  return (
                    <li
                      key={`${revision.artifactDigest}:${revision.since ?? ''}`}
                      className={`ef-timeline__item${revision.current ? ' ef-timeline__item--current' : ''}${revision.current && isOff(state) ? ' ef-timeline__item--paused' : ''}`}
                      data-testid="revision"
                    >
                      <span className="ef-timeline__dot" aria-hidden="true" />
                      <div className="ef-timeline__main">
                        <p className="ef-timeline__title">
                          Version {revision.version}
                          {revision.current ? (
                            <span className="ef-timeline__now">
                              {isOff(state) ? 'Off now' : 'Live now'}
                            </span>
                          ) : null}
                        </p>
                        <p className="ef-row__meta">
                          {originText(revision, words.provider)}
                          {since ? ` ${revision.current ? 'Live' : 'Ran'} from ${since}.` : ''}
                        </p>
                        <TechnicalDetails
                          rows={[
                            { label: 'Artifact', value: revision.artifactDigest },
                            {
                              label: 'Generation',
                              value: revision.current ? state.active?.observedGeneration : null,
                            },
                          ]}
                        />
                      </div>
                      {!revision.current &&
                      words.canPublish &&
                      state.active?.state === 'enabled' ? (
                        <button
                          type="button"
                          className="ef-button"
                          aria-disabled={pending || undefined}
                          title={pending ? 'Wait for the request under way to finish.' : undefined}
                          onClick={() => {
                            if (!pending) setRestoring(revision);
                          }}
                        >
                          Restore {revision.version}
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            )}
            {!words.canPublish && state.history.length > 1 ? (
              <p className="ef-hint">Ask an admin to restore an earlier version.</p>
            ) : null}
            {isOff(state) && words.canPublish && state.history.length > 1 ? (
              <p className="ef-hint">Turn it on again to restore an earlier version.</p>
            ) : null}
          </section>
          <Switches feature={state} />
        </div>
      )}
      {restoring && state ? (
        <RestoreDialog feature={state} revision={restoring} onClose={() => setRestoring(null)} />
      ) : null}
    </div>
  );
}

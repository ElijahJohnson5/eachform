'use client';

// A revision the provider offers: a template the organization doesn't use yet, or an update to
// one it does. Preview it with sample data, read what it changes, and publish it; the provider's
// publish policy decides whether it goes live at once, waits for their review or is not allowed
// (ADR-0020, ADR-0027), and the preview says which it would be.

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { ChangeList } from './changes.tsx';
import { PolicyDenied, PolicyOutlook, policyDenial } from './decision.tsx';
import { featureName } from './format.ts';
import { PreviewCanvas } from './preview-canvas.tsx';
import { readPreview, readPublication } from './read.ts';
import { problemText, studioRequest } from './request.ts';
import { useStudioSession } from './session.tsx';
import { featureStatus, isPending } from './status.ts';
import type { PreviewPackage, PublicationDecision } from './types.ts';
import { Busy, Icon, StatusDetail, StatusPill, TechnicalDetails } from './ui.tsx';

export function OfferView({
  feature,
  offer,
}: {
  readonly feature: string;
  readonly offer: string;
}): ReactNode {
  const { client, navigate, features, refresh, words, fail } = useStudioSession();
  const [preview, setPreview] = useState<PreviewPackage | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [denied, setDenied] = useState<PublicationDecision | null>(null);
  const [sending, setSending] = useState(false);
  const state = features?.find((candidate) => candidate.feature === feature);
  const name = featureName(feature, state?.name);
  const installed = state?.active !== null && state?.active !== undefined;
  const pending = state ? isPending(state) : false;

  useEffect(() => {
    const controller = new AbortController();
    studioRequest(client, `offers/${offer}/preview`, 'GET', readPreview, {
      signal: controller.signal,
    }).then(setPreview, (error: unknown) => {
      if (controller.signal.aborted) return;
      fail(error);
      setProblem(problemText(error));
    });
    return () => controller.abort();
  }, [client, offer, fail]);

  const publish = async (bindingDigest: string) => {
    setSending(true);
    setProblem(null);
    setDenied(null);
    try {
      await studioRequest(client, `offers/${offer}/publication`, 'POST', readPublication, {
        body: { bindingDigest },
      });
      await refresh();
    } catch (error) {
      const denial = policyDenial(error);
      if (denial) {
        setDenied(denial);
        void refresh();
      } else {
        fail(error);
        setProblem(problemText(error));
      }
    } finally {
      setSending(false);
    }
  };

  const status = state ? featureStatus(state, words) : null;
  // A predicted denial hides Publish; any other prediction is decided again on publishing.
  const blocked = denied !== null || preview?.decision?.outcome === 'deny';
  const binding = blocked ? null : (preview?.binding ?? null);
  const label = installed ? `Publish version ${preview?.offer.version ?? ''}` : 'Use this template';
  return (
    <div className="ef-editor" data-testid="offer-view">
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
          {preview ? `${name} ${preview.offer.version}` : name}
        </h2>
        <div className="ef-editor__status" aria-live="polite">
          {status ? <StatusPill status={status} state={state?.requests[0]?.state} /> : null}
        </div>
        <div className="ef-editor__actions">
          {binding && words.canPublish && !pending ? (
            <button
              type="button"
              className="ef-button ef-button--primary"
              aria-disabled={sending || undefined}
              onClick={() => {
                if (!sending) void publish(binding.digest);
              }}
            >
              {sending ? 'Publishing…' : label}
            </button>
          ) : null}
          {binding && !words.canPublish ? (
            <p className="ef-editor__ask">Ask an admin to publish</p>
          ) : null}
        </div>
      </div>
      {status && pending ? (
        <div className={`ef-statusline ef-statusline--${status.tone}`} data-testid="offer-status">
          <div className="ef-statusline__text">
            <p className="ef-statusline__sentence">{status.sentence}</p>
            <StatusDetail detail={status.detail} />
          </div>
        </div>
      ) : null}
      {problem ? (
        <p className="ef-notice ef-notice--danger" role="alert" data-testid="studio-problem">
          {problem}
        </p>
      ) : null}
      {denied ? <PolicyDenied decision={denied} provider={words.provider} /> : null}
      {preview === null ? (
        problem ? null : (
          <div className="ef-state">
            <Busy label="Loading the preview…" />
          </div>
        )
      ) : (
        <div className="ef-offer">
          <section className="ef-pane" aria-label="What changes">
            <div className="ef-pane__head">
              <h3 className="ef-pane__title">What changes</h3>
              <p className="ef-pane__note">
                {preview.active
                  ? `Your team has version ${preview.active.version} now.`
                  : 'Your team doesn’t use this yet.'}
              </p>
            </div>
            {/* Once requested, the status line above says where it stands. */}
            {denied || pending ? null : (
              <PolicyOutlook decision={preview.decision} provider={words.provider} />
            )}
            <ChangeList review={preview.review} changes={preview.changes} testId="review-changes" />
            {binding || blocked ? null : (
              <p className="ef-notice ef-notice--attention" role="alert">
                This version can’t be published: {preview.problem?.message ?? 'it isn’t available.'}
              </p>
            )}
            <TechnicalDetails
              rows={[
                { label: 'Offer', value: preview.offer.id },
                { label: 'Artifact', value: preview.offer.artifactDigest },
                { label: 'Manifest', value: preview.offer.manifestDigest },
                { label: 'Build report', value: preview.offer.reportDigest },
                { label: 'Binding', value: binding?.digest },
                { label: 'Live artifact', value: preview.active?.artifactDigest },
              ]}
            />
          </section>
          <section className="ef-pane" aria-label="Preview">
            <PreviewCanvas
              feature={preview.offer.feature}
              pages={preview.pages}
              fixtures={preview.fixtures}
              initialSlug={
                preview.pages.find(
                  (page) =>
                    page.id ===
                    (preview.changes.find((change) => change.kind === 'page_added')?.subject ??
                      preview.changes.find((change) => change.subject)?.subject),
                )?.slug
              }
              draft
              caption={`Version ${preview.offer.version}, sample data`}
            />
          </section>
        </div>
      )}
    </div>
  );
}

'use client';

import { useCallback, useEffect, useState } from 'react';

import { StudioPreview } from './studio-preview.tsx';
import type { PreviewPackage } from './studio-preview.tsx';
import { CONTEXT_CHANGED, StudioRequestError, isRecord, studioRequest } from './studio-request.ts';
import type { StudioInstance } from './studio-request.ts';

interface Publication {
  readonly id: string;
  readonly kind: 'publish' | 'rollback';
  readonly state: string;
  readonly version: string;
  readonly artifactDigest: string;
  readonly reason: string | null;
  readonly nextStep: string | null;
}

interface FeatureState {
  readonly feature: string;
  readonly active: {
    readonly version: string;
    readonly artifactDigest: string;
    readonly state: string;
    readonly origin?: StudioOrigin | null;
  } | null;
  readonly offers: readonly {
    readonly id: string;
    readonly version: string;
    readonly artifactDigest: string;
    /** A build of this organization's own Studio draft (ADR-0024), or `null`. */
    readonly origin?: { readonly kind: string; readonly draftVersion: number } | null;
  }[];
  readonly requests: readonly Publication[];
  readonly history: readonly {
    readonly version: string;
    readonly artifactDigest: string;
    readonly current: boolean;
    /** A revision published from this organization's Studio draft (ADR-0025), or `null`. */
    readonly origin?: StudioOrigin | null;
  }[];
}

interface StudioOrigin {
  readonly kind: string;
  readonly draftVersion: number;
}

const draftLabel = (origin: StudioOrigin | null | undefined) =>
  origin ? ` (your Studio draft ${origin.draftVersion})` : '';

export const STATE_TEXT: Readonly<Record<string, string>> = {
  awaiting_approval: 'Awaiting approval by your provider',
  deploying: 'Approved, deploying',
  active: 'Active',
  replaced: 'Replaced by a later change',
  refused: 'Refused',
  stale: 'Out of date',
  failed: 'Failed to deploy',
};
const PENDING = new Set(['awaiting_approval', 'deploying']);

// The relay already checked the shape it forwards; these only narrow it for rendering.
const readFeatures = (value: unknown): readonly FeatureState[] | undefined =>
  isRecord(value) && Array.isArray(value['features'])
    ? (value['features'] as readonly FeatureState[])
    : undefined;
function isPublication(value: unknown): value is Publication {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['state'] === 'string' &&
    typeof value['version'] === 'string'
  );
}
function isPreview(value: unknown): value is PreviewPackage {
  return (
    isRecord(value) &&
    isRecord(value['offer']) &&
    Array.isArray(value['pages']) &&
    isRecord(value['fixtures']) &&
    isRecord(value['review']) &&
    Array.isArray(value['changes'])
  );
}
export const readPublication = (value: unknown): Publication | undefined =>
  isPublication(value) ? value : undefined;
export const readPreview = (value: unknown): PreviewPackage | undefined =>
  isPreview(value) ? value : undefined;

function title(slug: string): string {
  return slug
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function PublicationLine({ publication }: { readonly publication: Publication }) {
  const failed = ['refused', 'stale', 'failed'].includes(publication.state);
  return (
    <li data-testid="publication" data-state={publication.state} className="text-sm">
      <span className="font-medium">
        {publication.kind === 'rollback' ? 'Restore' : 'Publish'} {publication.version}:
      </span>{' '}
      <span className={failed ? 'text-red-800' : 'text-slate-700'}>
        {STATE_TEXT[publication.state] ?? publication.state}
      </span>
      {publication.reason ? <span className="text-slate-600"> — {publication.reason}</span> : null}
      {publication.nextStep ? <p className="text-slate-600">{publication.nextStep}</p> : null}
    </li>
  );
}

/**
 * Offered revisions, publication state and history of this organization. Rendered by the
 * workspace once it is connected; a changed organization goes to the workspace (`onContextChanged`),
 * which clears everything.
 */
export function StudioPublishing({
  instance,
  onContextChanged,
}: {
  readonly instance: StudioInstance;
  readonly onContextChanged: (error: StudioRequestError) => void;
}) {
  const [features, setFeatures] = useState<readonly FeatureState[] | null>(null);
  const [preview, setPreview] = useState<PreviewPackage | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblemText] = useState<string | null>(null);
  const report = useCallback(
    (error: unknown) => {
      if (error instanceof StudioRequestError && error.code === CONTEXT_CHANGED) {
        onContextChanged(error);
      } else {
        setProblemText(error instanceof Error ? error.message : 'Studio is unavailable.');
      }
    },
    [onContextChanged],
  );

  const { header, value } = instance;
  const load = useCallback(
    (signal?: AbortSignal) =>
      studioRequest(
        { header, value },
        'features',
        'GET',
        readFeatures,
        signal ? { signal } : {},
      ).then(setFeatures, (error: unknown) => {
        if (!signal?.aborted) report(error);
      }),
    [header, value, report],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  // While something waits for the provider or the runtime, follow it.
  const pending = features?.some((feature) =>
    feature.requests.some((request) => PENDING.has(request.state)),
  );
  useEffect(() => {
    const timer = pending ? setInterval(() => void load(), 2000) : undefined;
    return () => clearInterval(timer);
  }, [pending, load]);

  async function act(run: () => Promise<unknown>) {
    setBusy(true);
    setProblemText(null);
    try {
      await run();
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
      await load();
    }
  }

  const open = (offerId: string) =>
    act(async () =>
      setPreview(await studioRequest(instance, `offers/${offerId}/preview`, 'GET', readPreview)),
    );
  const request = (offerId: string, bindingDigest: string) =>
    act(async () => {
      await studioRequest(instance, `offers/${offerId}/publication`, 'POST', readPublication, {
        body: { bindingDigest },
      });
      setPreview(null);
    });
  const restore = (feature: string, target: string, expected: string) =>
    act(() =>
      studioRequest(instance, `features/${feature}/rollback`, 'POST', readPublication, {
        body: { targetArtifactDigest: target, expectedArtifactDigest: expected },
      }),
    );

  return (
    <div className="space-y-6">
      {problem ? (
        <p role="alert" data-testid="studio-problem" className="text-sm text-red-800">
          {problem}
        </p>
      ) : null}
      {features === null ? (
        <p className="text-sm text-slate-600">Loading features…</p>
      ) : features.length === 0 ? (
        <p className="text-sm text-slate-600">Your provider has not offered any features yet.</p>
      ) : (
        features.map((feature) => (
          <article
            key={feature.feature}
            data-testid={`feature-${feature.feature}`}
            className="rounded-lg border border-slate-200 bg-white p-5"
          >
            <h2 className="font-semibold">{title(feature.feature)}</h2>
            <p data-testid="active-revision" className="mt-1 text-sm text-slate-600">
              {feature.active
                ? `Your organization runs revision ${feature.active.version}${draftLabel(feature.active.origin)}${feature.active.state === 'disabled' ? ' (turned off by your provider)' : ''}.`
                : 'Not installed for your organization.'}
            </p>

            <h3 className="mt-4 text-sm font-medium">Revisions you can preview</h3>
            <ul className="mt-1 space-y-1">
              {feature.offers.map((offer) => (
                <li key={offer.id} className="flex items-center gap-3 text-sm">
                  <span>{offer.version}</span>
                  {offer.origin ? (
                    <span className="text-slate-500">
                      your Studio draft {offer.origin.draftVersion}
                    </span>
                  ) : null}
                  {offer.artifactDigest === feature.active?.artifactDigest ? (
                    <span className="text-slate-500">current</span>
                  ) : (
                    <button
                      type="button"
                      className="text-blue-800 underline"
                      disabled={busy}
                      onClick={() => void open(offer.id)}
                    >
                      Preview {offer.version}
                    </button>
                  )}
                </li>
              ))}
            </ul>

            {feature.requests.length > 0 ? (
              <>
                <h3 className="mt-4 text-sm font-medium">Publication</h3>
                <ul className="mt-1 space-y-2">
                  {feature.requests.slice(0, 3).map((publication) => (
                    <PublicationLine key={publication.id} publication={publication} />
                  ))}
                </ul>
              </>
            ) : null}

            {feature.history.some((revision) => !revision.current) ? (
              <>
                <h3 className="mt-4 text-sm font-medium">Earlier revisions</h3>
                <ul className="mt-1 space-y-1">
                  {feature.history
                    .filter((revision) => !revision.current)
                    .map((revision) => (
                      <li key={revision.artifactDigest} className="flex items-center gap-3 text-sm">
                        <span>
                          {revision.version}
                          {revision.origin ? (
                            <span className="text-slate-500">{draftLabel(revision.origin)}</span>
                          ) : null}
                        </span>
                        <button
                          type="button"
                          className="text-blue-800 underline"
                          disabled={busy}
                          onClick={() =>
                            void restore(
                              feature.feature,
                              revision.artifactDigest,
                              feature.active?.artifactDigest ?? '',
                            )
                          }
                        >
                          Restore {revision.version}
                        </button>
                      </li>
                    ))}
                </ul>
              </>
            ) : null}
          </article>
        ))
      )}
      {preview ? (
        <StudioPreview
          preview={preview}
          onClose={() => setPreview(null)}
          onRequest={(digest) => void request(preview.offer.id, digest)}
          requesting={busy}
        />
      ) : null}
    </div>
  );
}

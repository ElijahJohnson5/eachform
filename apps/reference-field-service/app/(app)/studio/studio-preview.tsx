'use client';

import { EachformPage } from '@eachform/react';
import type { JsonObject, JsonValue, LinkProps } from '@eachform/react';
import {
  PreviewRecordStore,
  createPreviewPageClient,
  previewAudience,
  previewPagePanel,
} from '@eachform/react/preview';
import type {
  PreviewPageSpec,
  PreviewRecord,
  PreviewSample,
  PreviewWrite,
} from '@eachform/react/preview';
import { createContext, use, useMemo, useState } from 'react';

import { fieldOpsComponents } from '../../../src/ui/eachform-components.tsx';
import type { Review, ReviewChange } from '../../../src/ui/studio-review-text.ts';
import { StudioReview } from './studio-review.tsx';

/** The control plane's preview package of one offered revision (as the relay passed it). */
export interface PreviewPackage {
  readonly offer: {
    readonly id: string;
    readonly feature: string;
    readonly version: string;
    readonly artifactDigest: string;
    readonly manifestDigest: string;
    readonly reportDigest: string;
  };
  readonly pages: readonly PreviewPageSpec[];
  readonly fixtures: {
    readonly description?: string;
    readonly pageContext: JsonObject;
    readonly resources: Readonly<Record<string, JsonValue>>;
    readonly records: Readonly<Record<string, readonly PreviewRecord[]>>;
    readonly samples: readonly PreviewSample[];
  };
  readonly review: Review;
  readonly active: { readonly version: string; readonly artifactDigest: string } | null;
  readonly changes: readonly ReviewChange[];
  readonly binding: { readonly digest: string; readonly document: unknown } | null;
  readonly problem: { readonly code: string; readonly message: string } | null;
}

interface Location {
  readonly slug: string;
  readonly context: JsonObject;
}

const Navigate = createContext<(to: Location) => void>(() => {});

/** Feature links move between the previewed pages; nothing navigates away from Studio. */
function PreviewLink({ slug, context, children }: LinkProps) {
  const go = use(Navigate);
  return (
    <button
      type="button"
      className="text-sm font-medium text-blue-700 underline-offset-2 hover:underline"
      onClick={() => go({ slug, context: { ...context } })}
    >
      {children}
    </button>
  );
}

const components = { ...fieldOpsComponents, Link: PreviewLink };

function describeWrite(write: PreviewWrite): string {
  const name = typeof write.values['name'] === 'string' ? ` “${write.values['name']}”` : '';
  return write.kind === 'create'
    ? `Would add ${write.collection} record${name}.`
    : `Would save ${write.collection} record${name}.`;
}

export function StudioPreview({
  preview,
  onClose,
  onRequest,
  requesting,
}: {
  readonly preview: PreviewPackage;
  readonly onClose: () => void;
  readonly onRequest: (bindingDigest: string) => void;
  readonly requesting: boolean;
}) {
  const { offer, fixtures, pages } = preview;
  const firstPage = pages.find((page) => page.slug === 'job-equipment') ?? pages[0];
  const [sampleId, setSampleId] = useState(fixtures.samples[0]?.id ?? '');
  const [location, setLocation] = useState<Location | null>(
    firstPage ? { slug: firstPage.slug, context: fixtures.pageContext } : null,
  );
  const [writes, setWrites] = useState<readonly { n: number; write: PreviewWrite }[]>([]);
  // One in-memory copy per preview; closing the preview drops it.
  const store = useMemo(() => new PreviewRecordStore(fixtures.records), [fixtures.records]);
  const client = useMemo(
    () =>
      createPreviewPageClient({
        feature: offer.feature,
        pages,
        store,
        resources: fixtures.resources,
        onWrite: (write) =>
          setWrites((previous) => [...previous, { n: previous.length + 1, write }]),
      }),
    [offer.feature, pages, store, fixtures.resources],
  );
  const sample = fixtures.samples.find((candidate) => candidate.id === sampleId);
  const page = pages.find((candidate) => candidate.slug === location?.slug);
  const access = page && sample ? previewAudience(page, sample) : undefined;
  // Recomputed on every render (a preview write re-renders), so the page shows what a user
  // would see next.
  const panel =
    page && location && access?.allowed
      ? previewPagePanel(offer.feature, page, store, fixtures.resources, location.context)
      : null;

  return (
    <section
      aria-labelledby="preview-title"
      className="space-y-4 rounded-lg border border-slate-200 bg-white p-5"
    >
      <header className="flex items-start justify-between gap-4">
        <div>
          <h2 id="preview-title" className="font-semibold">
            Preview: {offer.feature} {offer.version}
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            The tested build your provider offered, with synthetic data only. Nothing you do here
            reaches FieldOps or your records.
          </p>
        </div>
        <button type="button" className="text-sm text-slate-700 underline" onClick={onClose}>
          Close preview
        </button>
      </header>

      <fieldset className="flex flex-wrap gap-4 text-sm">
        <legend className="mb-1 font-medium">See it as</legend>
        {fixtures.samples.map((candidate) => (
          <label key={candidate.id} className="flex items-center gap-2">
            <input
              type="radio"
              name="preview-sample"
              value={candidate.id}
              checked={candidate.id === sampleId}
              onChange={() => setSampleId(candidate.id)}
            />
            {candidate.label}
          </label>
        ))}
      </fieldset>

      <nav aria-label="Preview pages" className="flex flex-wrap gap-2">
        {pages.map((candidate) => (
          <button
            key={candidate.id}
            type="button"
            aria-current={candidate.slug === location?.slug ? 'page' : undefined}
            className="rounded-md border border-slate-300 px-2 py-1 text-sm aria-[current=page]:bg-slate-100"
            onClick={() => setLocation({ slug: candidate.slug, context: fixtures.pageContext })}
          >
            {candidate.title}
          </button>
        ))}
      </nav>

      <div
        data-testid="preview-page"
        className="rounded-md border border-dashed border-slate-300 p-4"
      >
        {!page || !access ? (
          <p className="text-sm text-slate-600">Choose a page.</p>
        ) : !access.allowed ? (
          <output data-testid="preview-blocked" className="block text-sm text-amber-900">
            Not shown: {access.reason}
          </output>
        ) : panel === null ? (
          <output className="block text-sm text-slate-600">
            This page is about a record the sample data does not have.
          </output>
        ) : (
          <>
            <h3 className="mb-3 text-lg font-semibold">{page.title}</h3>
            <Navigate value={setLocation}>
              <EachformPage
                key={`${sampleId}:${page.slug}:${JSON.stringify(location?.context)}`}
                page={{ slug: page.slug, title: page.title, panel }}
                pageContext={location?.context ?? {}}
                surface="custom.page"
                client={client}
                components={components}
              />
            </Navigate>
          </>
        )}
      </div>
      {writes.length > 0 ? (
        <ul aria-label="Preview changes" className="list-disc pl-5 text-sm text-slate-700">
          {writes.map(({ n, write }) => (
            <li key={n}>{describeWrite(write)} Only in this preview.</li>
          ))}
        </ul>
      ) : null}

      <StudioReview preview={preview} onRequest={onRequest} requesting={requesting} />
    </section>
  );
}

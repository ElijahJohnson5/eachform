'use client';

import type { PreviewPageSpec } from '@eachform/react/preview';
import type { ReactNode } from 'react';

import { useStudioConfig } from './studio-config.tsx';
import { PreviewCanvas } from './studio-preview-canvas.tsx';
import type { PreviewFixtureData } from './studio-preview-canvas.tsx';
import type { Review, ReviewChange } from './studio-review-text.ts';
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
  readonly fixtures: PreviewFixtureData;
  readonly review: Review;
  readonly active: { readonly version: string; readonly artifactDigest: string } | null;
  readonly changes: readonly ReviewChange[];
  readonly binding: { readonly digest: string; readonly document: unknown } | null;
  readonly problem: { readonly code: string; readonly message: string } | null;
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
}): ReactNode {
  const { provider } = useStudioConfig();
  const { offer, fixtures, pages } = preview;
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
            reaches {provider} or your records.
          </p>
        </div>
        <button type="button" className="text-sm text-slate-700 underline" onClick={onClose}>
          Close preview
        </button>
      </header>

      <PreviewCanvas
        feature={offer.feature}
        pages={pages}
        fixtures={fixtures}
        initialSlug="job-equipment"
      />

      <StudioReview preview={preview} onRequest={onRequest} requesting={requesting} />
    </section>
  );
}

'use client';

import type { ReactNode } from 'react';

import { useStudioConfig } from './studio-config.tsx';
import type { PreviewPackage } from './studio-preview.tsx';
import { audienceText, changeText, hostDecides, operationsText } from './studio-review-text.ts';

/** What the revision proposes and changes, and the request for it (bound to this review). */
export function StudioReview({
  preview,
  onRequest,
  requesting,
}: {
  readonly preview: PreviewPackage;
  readonly onRequest: (bindingDigest: string) => void;
  readonly requesting: boolean;
}): ReactNode {
  const words = useStudioConfig();
  const { review, changes, active, binding, problem } = preview;
  return (
    <section aria-labelledby="review-title" className="space-y-3 border-t border-slate-200 pt-4">
      <h3 id="review-title" className="font-semibold">
        What changes
      </h3>
      {review.description ? <p className="text-sm text-slate-700">{review.description}</p> : null}
      <ul data-testid="review-changes" className="list-disc space-y-1 pl-5 text-sm">
        {changes.length === 0 ? (
          <li>Nothing visible changes against your current revision.</li>
        ) : (
          changes.map((change) => (
            <li key={`${change.kind}:${change.subject}`}>{changeText(change, review, words)}</li>
          ))
        )}
      </ul>
      <p className="text-sm text-slate-600">
        {active
          ? `Your organization runs revision ${active.version} now.`
          : 'Your organization does not run this feature yet.'}
      </p>

      <details className="text-sm">
        <summary className="cursor-pointer font-medium">Pages, records and permissions</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5">
          {review.pages.map((page) => (
            <li key={page.id}>
              “{page.title}”{page.navigation ? ` (menu: ${page.navigation})` : ''}.{' '}
              {audienceText(page.audience, words)}
            </li>
          ))}
          {review.collections.map((collection) => (
            <li key={collection.name}>{operationsText(collection, words)}</li>
          ))}
          {review.permissions.map((permission) => (
            <li key={permission.name}>
              Uses the {words.provider} permission “{permission.name}”
              {permission.description ? `: ${permission.description}` : ''}.
            </li>
          ))}
        </ul>
      </details>
      <p className="text-sm font-medium">{hostDecides(words)}</p>

      {binding ? (
        <div className="flex items-center gap-3">
          <button
            type="button"
            className="rounded-md bg-blue-800 px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
            disabled={requesting}
            onClick={() => onRequest(binding.digest)}
          >
            {requesting ? 'Requesting…' : `Request publication of ${preview.offer.version}`}
          </button>
          <span className="text-xs text-slate-500">
            Your provider approves exactly this build for your organization only.
          </span>
        </div>
      ) : (
        <p role="alert" className="text-sm text-amber-900">
          This revision cannot be requested: {problem?.message ?? 'it is not available.'}
        </p>
      )}
    </section>
  );
}

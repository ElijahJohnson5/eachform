'use client';

import {
  HOST_DECIDES,
  audienceText,
  changeText,
  operationsText,
} from '../../../src/ui/studio-review-text.ts';
import type { AuthoringView } from './studio-authoring-view.ts';
import { featureTitle } from './studio-authoring-view.ts';
import { PreviewCanvas } from './studio-preview-canvas.tsx';

/**
 * The last valid draft of a conversation (or the installed revision before there is one), on
 * synthetic data, with what it changes. A model-authored draft is a proposal only: there is no
 * way to publish it from here.
 */
export function AuthoringDraft({ view }: { readonly view: AuthoringView }) {
  const { draft, installed, conversation } = view;
  const preview = draft?.preview ?? installed?.preview;
  if (!preview || !preview.fixtures) {
    return (
      <p className="text-sm text-slate-600">
        Studio has no synthetic data to preview {featureTitle(conversation.feature)} with.
      </p>
    );
  }
  const added = draft?.changes.find((change) => change.kind === 'page_added')?.subject;
  const changedPage = draft?.changes.find((change) => change.subject)?.subject;
  const initialSlug = preview.pages.find((page) => page.id === (added ?? changedPage))?.slug;
  return (
    <section
      aria-labelledby="authoring-preview-title"
      data-testid="authoring-preview"
      className="space-y-4 rounded-lg border border-slate-200 bg-white p-5"
    >
      <header>
        <h3 id="authoring-preview-title" className="font-semibold">
          {draft
            ? `Draft ${draft.version}: ${featureTitle(conversation.feature)} ${draft.review.version}`
            : `Installed: ${featureTitle(conversation.feature)} ${installed?.version ?? ''}`}
        </h3>
        <p className="mt-1 text-sm text-slate-600">
          {draft
            ? 'A proposal Studio checked against what FieldOps offers, shown with synthetic data only. Your installed revision and your records are unchanged.'
            : 'Your installed revision, shown with synthetic data only.'}
        </p>
      </header>

      <PreviewCanvas
        key={draft ? `draft-${draft.version}` : 'installed'}
        feature={preview.feature}
        pages={preview.pages}
        fixtures={preview.fixtures}
        initialSlug={initialSlug}
      />

      {draft ? (
        <section aria-labelledby="draft-review-title" className="space-y-3 border-t pt-4">
          <h4 id="draft-review-title" className="font-semibold">
            What this draft changes
          </h4>
          <ul data-testid="authoring-changes" className="list-disc space-y-1 pl-5 text-sm">
            {draft.changes.length === 0 ? (
              <li>Nothing visible changes against your installed revision.</li>
            ) : (
              draft.changes.map((change) => (
                <li key={`${change.kind}:${change.subject}`}>{changeText(change, draft.review)}</li>
              ))
            )}
          </ul>
          <details className="text-sm">
            <summary className="cursor-pointer font-medium">
              Who can use it, and what it touches
            </summary>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              {draft.review.pages.map((page) => (
                <li key={page.id}>
                  “{page.title}”{page.navigation ? ` (menu: ${page.navigation})` : ''}.{' '}
                  {audienceText(page.audience)}
                </li>
              ))}
              {draft.review.collections.map((collection) => (
                <li key={collection.name}>{operationsText(collection)}</li>
              ))}
              {draft.review.uses.resources.map((resource) => (
                <li key={resource}>Reads FieldOps data through “{resource}”.</li>
              ))}
              {draft.review.uses.actions.map((action) => (
                <li key={action}>Runs the FieldOps action “{action}”.</li>
              ))}
              {draft.review.permissions.map((permission) => (
                <li key={permission.name}>
                  Uses the FieldOps permission “{permission.name}”
                  {permission.description ? `: ${permission.description}` : ''}.
                </li>
              ))}
            </ul>
          </details>
          {draft.warnings.map((warning) => (
            <p key={warning} className="text-sm text-amber-900">
              Note: {warning}.
            </p>
          ))}
          <p className="text-sm font-medium">{HOST_DECIDES}</p>
          <p className="text-xs text-slate-500">
            Drafts written with Studio cannot be published from here yet.
          </p>
        </section>
      ) : null}
    </section>
  );
}

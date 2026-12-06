'use client';

// What a draft or an offered revision changes, as a changelog: one line per change, marked added,
// changed or removed, then who can use it and what it touches, folded away. Words come from the
// control plane's structured review facts (`review-text.ts`), never from the model.

import type { ReactNode } from 'react';

import { useStudioConfig } from './config.tsx';
import { audienceText, changeText, hostDecides, operationsText } from './review-text.ts';
import type { Review, ReviewChange } from './review-text.ts';

type Mark = 'added' | 'changed' | 'removed';

const MARK_TEXT: Readonly<Record<Mark, string>> = {
  added: 'Added',
  changed: 'Changed',
  removed: 'Removed',
};

function markOf(change: ReviewChange): Mark {
  if (change.kind.endsWith('_added')) return 'added';
  if (change.kind.endsWith('_removed')) return 'removed';
  return 'changed';
}

export interface ChangeListProps {
  readonly review: Review & {
    readonly uses?: { readonly resources: readonly string[]; readonly actions: readonly string[] };
  };
  readonly changes: readonly ReviewChange[];
  readonly warnings?: readonly string[];
  /** `data-testid` of the list (the e2e specs select drafts and reviews separately). */
  readonly testId: string;
}

export function ChangeList({ review, changes, warnings = [], testId }: ChangeListProps): ReactNode {
  const words = useStudioConfig();
  const { provider } = words;
  // The version line is technical noise in a changelog; the rest is what people will notice.
  const visible = changes.filter((change) => change.kind !== 'version');
  return (
    <div className="ef-changes">
      {review.description ? <p className="ef-changes__summary">{review.description}</p> : null}
      <ul className="ef-changelog" data-testid={testId}>
        {visible.length === 0 ? (
          <li className="ef-changelog__item">
            Nothing your team sees changes against the live version.
          </li>
        ) : (
          visible.map((change) => {
            const mark = markOf(change);
            return (
              <li
                key={`${change.kind}:${change.subject}`}
                className={`ef-changelog__item ef-changelog__item--${mark}`}
              >
                <span className="ef-changelog__mark">{MARK_TEXT[mark]}</span>
                <span>{changeText(change, review, words)}</span>
              </li>
            );
          })
        )}
      </ul>
      {warnings.map((warning) => (
        // Whole sentences in the administrator's words (the engine's notes).
        <p key={warning} className="ef-notice ef-notice--attention">
          {warning}
        </p>
      ))}
      <details className="ef-disclosure">
        <summary>Who can use it, and what it touches</summary>
        <ul className="ef-disclosure__list">
          {review.pages.map((page) => (
            <li key={page.id}>
              “{page.title}”{page.navigation ? ` (menu: ${page.navigation})` : ''}.{' '}
              {audienceText(page.audience, words)}
            </li>
          ))}
          {review.collections.map((collection) => (
            <li key={collection.name}>{operationsText(collection, words)}</li>
          ))}
          {(review.uses?.resources ?? []).map((resource) => (
            <li key={resource}>
              Reads {provider} data through “{resource}”.
            </li>
          ))}
          {(review.uses?.actions ?? []).map((action) => (
            <li key={action}>
              Runs the {provider} action “{action}”.
            </li>
          ))}
          {review.permissions.map((permission) => (
            <li key={permission.name}>
              Uses the {provider} permission “{permission.name}”
              {permission.description ? `: ${permission.description}` : ''}.
            </li>
          ))}
        </ul>
      </details>
      <p className="ef-hint">{hostDecides(words)}</p>
    </div>
  );
}

'use client';

// Drafts waiting to be published, on Home for someone who may publish but not draft (D8): what
// teammates saved, newest first, each opened read only to check and publish.

import { useCallback, useEffect, useId, useState } from 'react';
import type { ReactNode } from 'react';

import { featureName, formatWhen } from './format.ts';
import { readSavedDrafts } from './read.ts';
import { problemText, studioRequest } from './request.ts';
import { knownFeature, useStudioSession } from './session.tsx';
import type { SavedDraft } from './types.ts';
import { Busy } from './ui.tsx';

/** "Draft 3, saved on Dec 6, 2026 by a teammate." */
export function savedLine(draft: SavedDraft): string {
  const when = formatWhen(draft.savedAt);
  const who = draft.yours ? 'you' : 'a teammate';
  return `Draft ${draft.draftVersion}, saved ${when ? `on ${when} ` : ''}by ${who}.`;
}

export function SavedDrafts(): ReactNode {
  const session = useStudioSession();
  const { client, navigate, features, fail } = session;
  const uid = useId();
  const [drafts, setDrafts] = useState<readonly SavedDraft[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const listed = await studioRequest(
          client,
          'authoring/conversations',
          'GET',
          readSavedDrafts,
          signal ? { signal } : {},
        );
        setDrafts(listed);
        setProblem(null);
      } catch (error) {
        if (signal?.aborted) return;
        fail(error);
        setProblem(problemText(error));
      }
    },
    [client, fail],
  );

  // Looked at again whenever the organization's features are (after a publish, on return).
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, features]);

  return (
    <section
      className="ef-section"
      aria-labelledby={`${uid}-drafts`}
      data-testid="studio-saved-drafts"
    >
      <div className="ef-section__head">
        <h2 id={`${uid}-drafts`} className="ef-section__title" data-screen-heading tabIndex={-1}>
          Drafts waiting to be published
        </h2>
        <p className="ef-hint">
          Open a draft to see what it changes, check it, and publish it for your team.
        </p>
      </div>
      {problem ? (
        <div className="ef-notice ef-notice--danger" role="alert">
          <p>{problem}</p>
          <button type="button" className="ef-button" onClick={() => void load()}>
            Try again
          </button>
        </div>
      ) : drafts === null ? (
        <div className="ef-state">
          <Busy label="Loading drafts…" />
        </div>
      ) : drafts.length === 0 ? (
        <p className="ef-empty">
          No drafts are waiting. When a teammate saves one, it shows here for you to publish.
        </p>
      ) : (
        <ul className="ef-rows">
          {drafts.map((draft) => {
            const name = featureName(
              draft.feature,
              draft.name ?? knownFeature(session, draft.feature)?.name,
            );
            return (
              <li
                key={draft.conversation}
                className="ef-row ef-row--draft"
                data-testid={`saved-draft-${draft.conversation}`}
              >
                <div className="ef-row__main">
                  <h3 className="ef-row__title">{name}</h3>
                  <p className="ef-row__meta">{savedLine(draft)}</p>
                </div>
                <div className="ef-row__actions">
                  <button
                    type="button"
                    className="ef-button"
                    aria-label={`Open the ${name} draft`}
                    onClick={() =>
                      navigate({
                        name: 'review',
                        feature: draft.feature,
                        conversation: draft.conversation,
                      })
                    }
                  >
                    Open
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

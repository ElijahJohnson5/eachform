'use client';

// Why Studio did not save a direct edit, said beside what the admin was changing (the layout,
// the menu, the preview's edit controls), not only in the chat, which may be a tab away. Each
// surface shows only the refusal of its own save: `useEditRefusal` remembers whether its last
// save came back unsaved. The notice is an alert, and takes focus once, so a keyboard user
// whose Save button was disabled while saving lands on the reason. The surface keeps what the
// admin arranged, so they can change it and save again.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

/** A refused direct edit: the relay's code and the words for the admin. */
export interface EditRefusalText {
  readonly code: string;
  readonly message: string;
}

/** Codes for which nothing reached the draft and trying again later may work. */
const TRY_LATER = new Set(['studio_unavailable']);

/** What the admin reads: the refusal, and for a dropped connection what to do next. */
export function refusalText(refusal: EditRefusalText): string {
  return TRY_LATER.has(refusal.code)
    ? `${refusal.message} Nothing was saved: try again in a moment.`
    : refusal.message;
}

export interface EditRefusalState {
  /** The refusal of this surface's last save, if it was refused. */
  readonly refusal: EditRefusalText | null;
  /** Runs a save of this surface (resolves `false` when it was not saved). */
  readonly run: (save: () => Promise<boolean> | void) => Promise<boolean>;
}

/**
 * Tracks this surface's own saves: `outcome` is the conversation's last refusal (any surface's,
 * or the chat's); it shows here only after a save run through `run` came back unsaved, until the
 * next save here or until `reset` changes (a new draft).
 */
export function useEditRefusal(
  outcome: EditRefusalText | null,
  reset: unknown = null,
): EditRefusalState {
  const [mine, setMine] = useState(false);
  const last = useRef(reset);
  useEffect(() => {
    if (Object.is(last.current, reset)) return;
    last.current = reset;
    setMine(false);
  }, [reset]);
  const run = useCallback(async (save: () => Promise<boolean> | void): Promise<boolean> => {
    setMine(false);
    const saved = (await save()) !== false;
    setMine(!saved);
    return saved;
  }, []);
  return { refusal: mine ? outcome : null, run };
}

export function EditRefusal({
  refusal,
  testId,
  onReload,
}: {
  readonly refusal: EditRefusalText | null;
  readonly testId: string;
  /** Loads the latest draft, offered when the draft changed elsewhere. */
  readonly onReload?: (() => void) | undefined;
}): ReactNode {
  const notice = useRef<HTMLDivElement>(null);
  // Focus once per refusal: Save was disabled while saving, so focus would otherwise be lost.
  useEffect(() => {
    if (refusal !== null) notice.current?.focus();
  }, [refusal]);
  if (refusal === null) return null;
  return (
    <div
      ref={notice}
      tabIndex={-1}
      className="ef-notice ef-notice--attention"
      role="alert"
      data-testid={testId}
    >
      <p>{refusalText(refusal)}</p>
      {refusal.code === 'edit_conflict' && onReload !== undefined ? (
        <button type="button" className="ef-button" onClick={onReload}>
          Load the latest draft
        </button>
      ) : null}
    </div>
  );
}

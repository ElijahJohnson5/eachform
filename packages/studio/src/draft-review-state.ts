'use client';

// A saved draft opened read only (D8): load the conversation, and follow its check and its
// publication while they are under way. Nothing here starts, continues or saves a conversation:
// someone who may publish but not draft checks and publishes what a teammate saved.

import { useCallback, useEffect, useRef, useState } from 'react';

import { draftStep, following } from './draft-build.ts';
import type { DraftState, Phase, Problem } from './editor-state.ts';
import { readAuthoringView } from './read.ts';
import { CONTEXT_CHANGED, StudioRequestError, problemText, studioRequest } from './request.ts';
import { useStudioSession } from './session.tsx';
import type { AuthoringView } from './types.ts';

/** How often a check or a request under way is followed. */
const FOLLOW_MS = 2000;

export interface SavedDraftState extends DraftState {
  readonly phase: Phase;
}

const problemOf = (error: unknown): Problem => ({
  code: error instanceof StudioRequestError ? error.code : '',
  message: problemText(error),
});

export function useSavedDraft(conversation: string): SavedDraftState {
  const { client, fail, refresh } = useStudioSession();
  const [phase, setPhase] = useState<Phase>({ kind: 'starting' });
  const [view, setView] = useState<AuthoringView | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const shown = useRef<AuthoringView | null>(null);
  const path = `authoring/conversations/${conversation}`;

  // A view answered later than a newer one (a poll racing a check) never replaces it.
  const show = useCallback((next: AuthoringView) => {
    const current = shown.current;
    const kept =
      current && current.conversation.version > next.conversation.version ? current : next;
    shown.current = kept;
    setView(kept);
  }, []);

  const run = useCallback(
    async (action: () => Promise<AuthoringView>): Promise<boolean> => {
      setBusy(true);
      setProblem(null);
      try {
        show(await action());
        return true;
      } catch (error) {
        fail(error);
        if (!(error instanceof StudioRequestError && error.code === CONTEXT_CHANGED)) {
          setProblem(problemOf(error));
        }
        return false;
      } finally {
        setBusy(false);
      }
    },
    [fail, show],
  );

  const reload = useCallback(() => {
    void run(() => studioRequest(client, path, 'GET', readAuthoringView));
  }, [client, path, run]);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const opened = await studioRequest(client, path, 'GET', readAuthoringView, {
          signal: controller.signal,
        });
        show(opened);
        setPhase({ kind: 'ready' });
      } catch (error) {
        if (controller.signal.aborted) return;
        fail(error);
        setPhase({ kind: 'failed', problem: problemOf(error) });
      }
    })();
    return () => controller.abort();
  }, [client, path, show, fail]);

  // Follow a check or a request in the background; the organization's features with it.
  const step = view?.draft ? draftStep(view.draft.version, view.candidates ?? []) : null;
  const follow = step !== null && following(step);
  useEffect(() => {
    if (!follow) return undefined;
    const poll = async () => {
      try {
        show(await studioRequest(client, path, 'GET', readAuthoringView));
        void refresh();
      } catch (error) {
        if (error instanceof StudioRequestError && error.code === CONTEXT_CHANGED) fail(error);
      }
    };
    const timer = setInterval(() => void poll(), FOLLOW_MS);
    return () => clearInterval(timer);
  }, [follow, client, path, show, refresh, fail]);

  return { phase, view, busy, problem, reload, run };
}

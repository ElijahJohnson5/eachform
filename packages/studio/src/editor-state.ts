'use client';

// The Editor's conversation state: start or resume a conversation on a feature (or start a new
// feature of the organization's own, ADR-0033), send turns, and follow a draft's build and
// publication while they are under way. A view answered later than a
// newer one (a poll racing a turn) never replaces it.

import { useCallback, useEffect, useRef, useState } from 'react';

import { draftStep, following } from './draft-build.ts';
import { useTurns } from './editor-turns.ts';
import type { TurnsState } from './editor-turns.ts';
import { readAuthoringView } from './read.ts';
import { CONTEXT_CHANGED, StudioRequestError, problemText, studioRequest } from './request.ts';
import { useStudioSession } from './session.tsx';
import { rememberConversation, rememberPlace } from './storage.ts';
import type { AuthoringView } from './types.ts';

/** How often a build or a request under way is followed. */
const FOLLOW_MS = 2000;

export interface Problem {
  readonly code: string;
  readonly message: string;
}

export type Phase =
  | { readonly kind: 'starting' }
  | { readonly kind: 'ready' }
  /** The conversation could not be started or loaded (a refusal with its reason). */
  | { readonly kind: 'failed'; readonly problem: Problem };

function problemOf(error: unknown): Problem {
  return {
    code: error instanceof StudioRequestError ? error.code : '',
    message: problemText(error),
  };
}

export interface ConversationState {
  readonly phase: Phase;
  readonly view: AuthoringView | null;
  /** A request, edit or other change is under way: publishing, undo and edits wait. */
  readonly busy: boolean;
  /** Requests, edits, Undo and Stop (E3-b). */
  readonly turns: TurnsState;
  readonly problem: Problem | null;
  readonly send: (text: string) => void;
  readonly reload: () => void;
  /** Runs a request that answers with the conversation, showing its problem if it fails. */
  readonly run: (action: () => Promise<AuthoringView>) => Promise<boolean>;
  readonly clearProblem: () => void;
}

/** What publishing and the status line read of a conversation (the Editor's, or a saved draft's). */
export type DraftState = Pick<ConversationState, 'view' | 'busy' | 'problem' | 'reload' | 'run'>;

/** What a new conversation starts on: a feature, or a new feature called `called`. */
function startBody(feature: string | null, called: string | null): Record<string, string> {
  if (feature !== null) return { feature };
  return called === null ? { start: 'blank' } : { start: 'blank', name: called };
}

export function useConversation(
  feature: string | null,
  resume: string | null,
  prompt: string | null,
  called: string | null = null,
  place: string | null = null,
): ConversationState {
  const { client, fail, refresh } = useStudioSession();
  const [phase, setPhase] = useState<Phase>({ kind: 'starting' });
  const [view, setView] = useState<AuthoringView | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const viewRef = useRef<AuthoringView | null>(null);

  const show = useCallback(
    (next: AuthoringView) => {
      const shown = viewRef.current;
      const kept =
        shown?.conversation.id === next.conversation.id &&
        shown.conversation.version > next.conversation.version
          ? shown
          : next;
      viewRef.current = kept;
      setView(kept);
      // Remembered under the feature it is on (a new feature's id comes with its first view).
      rememberConversation(
        client.instance,
        next.conversation.feature,
        next.conversation.id,
        next.conversation.base?.artifactDigest ?? null,
      );
      if (place !== null) rememberPlace(client.instance, next.conversation.feature, place);
    },
    [client.instance, place],
  );

  const report = useCallback(
    (error: unknown) => {
      fail(error);
      if (!(error instanceof StudioRequestError && error.code === CONTEXT_CHANGED)) {
        setProblem(problemOf(error));
      }
    },
    [fail],
  );

  const run = useCallback(
    async (action: () => Promise<AuthoringView>): Promise<boolean> => {
      setBusy(true);
      setProblem(null);
      try {
        show(await action());
        return true;
      } catch (error) {
        report(error);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [report, show],
  );

  const id = view?.conversation.id;
  const reloadNow = useCallback(async () => {
    const shown = viewRef.current;
    if (!shown) return;
    try {
      show(
        await studioRequest(
          client,
          `authoring/conversations/${shown.conversation.id}`,
          'GET',
          readAuthoringView,
        ),
      );
    } catch (error) {
      report(error);
    }
  }, [client, report, show]);
  const turns = useTurns({
    client,
    view: () => viewRef.current,
    show,
    reload: reloadNow,
    fail,
    conversationId: id,
    place,
  });
  const { send } = turns;

  // Start (or resume) once per Editor: the route keys the Editor by feature, id and prompt.
  useEffect(() => {
    const controller = new AbortController();
    const open = async (): Promise<AuthoringView> => {
      if (resume) {
        try {
          return await studioRequest(
            client,
            `authoring/conversations/${resume}`,
            'GET',
            readAuthoringView,
            { signal: controller.signal },
          );
        } catch (error) {
          // A conversation that is gone (or another organization's) is forgotten, not shown.
          if (!(error instanceof StudioRequestError && error.code === 'not_found')) throw error;
          if (feature !== null) rememberConversation(client.instance, feature, null);
        }
      }
      return studioRequest(client, 'authoring/conversations', 'POST', readAuthoringView, {
        signal: controller.signal,
        body: startBody(feature, called),
      });
    };
    void (async () => {
      try {
        const opened = await open();
        if (controller.signal.aborted) return;
        show(opened);
        setPhase({ kind: 'ready' });
        // A new feature is the organization's from now on: Home lists it, with its name.
        if (feature === null) void refresh();
        if (prompt) send(prompt);
      } catch (error) {
        if (controller.signal.aborted) return;
        fail(error);
        setPhase({ kind: 'failed', problem: problemOf(error) });
      }
    })();
    return () => controller.abort();
  }, []);

  const reload = useCallback(() => {
    if (!id) return;
    void run(() =>
      studioRequest(client, `authoring/conversations/${id}`, 'GET', readAuthoringView),
    );
  }, [client, id, run]);

  // Follow a build or a request in the background: no busy state, problems only on a change of
  // organization. The organization's features are reloaded with it, so Home and History agree.
  // A conversation whose base no longer runs is closed; it is followed too, so it opens again
  // if the organization goes back to that version (a restore, a reinstall).
  const step = view?.draft ? draftStep(view.draft.version, view.candidates ?? []) : null;
  const closed = view !== null && !view.conversation.current;
  const follow = (step !== null && following(step)) || closed;
  useEffect(() => {
    if (!follow || !id) return undefined;
    const poll = async () => {
      try {
        show(
          await studioRequest(client, `authoring/conversations/${id}`, 'GET', readAuthoringView),
        );
        void refresh();
      } catch (error) {
        if (error instanceof StudioRequestError && error.code === CONTEXT_CHANGED) fail(error);
      }
    };
    const timer = setInterval(() => void poll(), FOLLOW_MS);
    return () => clearInterval(timer);
  }, [follow, id, client, show, refresh, fail]);

  return {
    phase,
    view,
    busy: busy || turns.working !== null || turns.editing,
    turns,
    problem,
    send,
    reload,
    run,
    clearProblem: () => setProblem(null),
  };
}

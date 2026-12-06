'use client';

// Studio turns as they happen (E3-b): a request gets a fresh turn id, streams what Studio is doing
// (status, and each change it applies, provisional until saved), and ends saved, as a question,
// unsupported, or refused. When the connection drops the turn goes on; Studio asks where it is,
// reattaches to its events or waits, and if it was never saved says so and offers Retry (a new
// turn id, the same text). Stop ends a turn: nothing provisional is saved. Direct edits and Undo
// are turns too, without a model call. The turn a tab waits for survives a reload.

// A turn is followed one step at a time (each answer decides the next request).
// oxlint-disable no-await-in-loop

import { useCallback, useEffect, useRef, useState } from 'react';

import { readAuthoringView } from './read.ts';
import {
  CONTEXT_CHANGED,
  StudioRequestError,
  errorOf,
  relayFetch,
  studioRequest,
} from './request.ts';
import type { StudioClient } from './request.ts';
import { forgetTurn, readTurnWhere, rememberTurn, turnEvents, waitingTurn } from './turn-events.ts';
import type { TurnEvent } from './turn-events.ts';
import type { AuthoringPreview, AuthoringView } from './types.ts';

/** Asking where a dropped turn is: every 2 s, for at most a turn's time and its lease. */
const WHERE_EVERY_MS = 2000;
const WHERE_ATTEMPTS = 160;

export interface Working {
  readonly turnId: string;
  readonly text: string;
  /** What Studio says it is doing. */
  readonly status: string;
  /** Changes applied so far (provisional: not saved). */
  readonly lines: readonly string[];
  /** The provisional draft's preview, once Studio changed something. */
  readonly preview: AuthoringPreview | null;
  /** `lost`: the connection dropped and Studio is finding out where the turn is. */
  readonly connection: 'live' | 'lost';
  readonly stopping: boolean;
}

/** Why the last request did not change the draft, and what to offer. */
export interface TurnOutcome {
  /** `unsaved`: offer Retry; `stopped`: the admin stopped it; `refused`: a reason to act on. */
  readonly kind: 'unsaved' | 'stopped' | 'refused';
  readonly code: string;
  readonly message: string;
  /** The request, for Retry. */
  readonly text: string | null;
}

export const UNSAVED = 'Studio’s last change wasn’t saved. Nothing in your draft changed.';
const STOPPED = 'Stopped. Studio didn’t change your draft.';

export interface TurnsState {
  readonly working: Working | null;
  readonly outcome: TurnOutcome | null;
  /** A direct edit or undo on its way. */
  readonly editing: boolean;
  /** The request box's text (restored when a request is refused or stopped). */
  readonly composer: string;
  readonly setComposer: (text: string) => void;
  readonly send: (text: string) => void;
  readonly retry: () => void;
  readonly stop: () => void;
  readonly edit: (ops: Readonly<Record<string, unknown>>) => Promise<boolean>;
  readonly undo: () => Promise<boolean>;
  readonly dismiss: () => void;
}

const newTurnId = (): string => crypto.randomUUID();

type Ended =
  | { readonly kind: 'view'; readonly view: AuthoringView }
  | {
      readonly kind: 'error';
      readonly error: StudioRequestError;
    };

export function useTurns(input: {
  readonly client: StudioClient;
  readonly view: () => AuthoringView | null;
  readonly show: (view: AuthoringView) => void;
  readonly reload: () => Promise<void>;
  readonly fail: (error: unknown) => void;
  readonly conversationId: string | undefined;
  /**
   * The host slot this conversation drafts for ("Add something here"): sent with every request
   * so the model places what it builds there. A hint; the relay and the checker decide.
   */
  readonly place?: string | null;
}): TurnsState {
  const { client, show, reload, fail, conversationId } = input;
  const place = input.place ?? null;
  const current = useRef(input.view);
  current.current = input.view;
  const [working, setWorking] = useState<Working | null>(null);
  const [outcome, setOutcome] = useState<TurnOutcome | null>(null);
  const [editing, setEditing] = useState(false);
  const [composer, setComposer] = useState('');
  const active = useRef<string | null>(null);

  const update = useCallback((turnId: string, change: (shown: Working) => Working) => {
    setWorking((shown) => (shown?.turnId === turnId ? change(shown) : shown));
  }, []);

  /** Shows a progress event; an outcome event ends the turn. */
  const apply = useCallback(
    (turnId: string, event: TurnEvent): Ended | null => {
      if (event.kind === 'status') {
        update(turnId, (shown) => ({ ...shown, status: event.text, connection: 'live' }));
        return null;
      }
      if (event.kind === 'ops') {
        update(turnId, (shown) => ({
          ...shown,
          lines: [...shown.lines, ...event.lines],
          preview: event.preview ?? shown.preview,
          connection: 'live',
        }));
        return null;
      }
      if (event.kind === 'view') return { kind: 'view', view: event.view };
      return {
        kind: 'error',
        error: new StudioRequestError(event.code, 409, event.message ?? undefined),
      };
    },
    [update],
  );

  /** Reads a turn's answer: its events until the outcome, or `null` when the stream ended early. */
  const consume = useCallback(
    async (turnId: string, response: Response, seen: { last: number }): Promise<Ended | null> => {
      const type = response.headers.get('content-type') ?? '';
      if (!type.startsWith('text/event-stream')) {
        const body: unknown = await response.json().catch(() => undefined);
        const view = response.ok ? readAuthoringView(body) : undefined;
        if (view) return { kind: 'view', view };
        // A refusal is an answer; a failed relay leaves the turn's fate to the control plane.
        return response.status === 409 || response.status === 403 || response.status === 404
          ? { kind: 'error', error: errorOf(response.status, body) }
          : null;
      }
      for await (const event of turnEvents(response)) {
        seen.last = Math.max(seen.last, event.id);
        const ended = apply(turnId, event);
        if (ended) return ended;
      }
      return null;
    },
    [apply],
  );

  const finish = useCallback(
    (conversation: string, turnId: string, text: string, ended: Ended | 'unsaved' | 'reloaded') => {
      if (active.current !== turnId) return;
      active.current = null;
      forgetTurn(conversation);
      setWorking(null);
      if (ended === 'reloaded') return;
      if (ended === 'unsaved') {
        setOutcome({ kind: 'unsaved', code: 'unsaved', message: UNSAVED, text });
        return;
      }
      if (ended.kind === 'view') {
        show(ended.view);
        return;
      }
      const { error } = ended;
      if (error.code === CONTEXT_CHANGED) {
        fail(error);
        return;
      }
      if (error.code === 'studio_unavailable' || error.code === 'turn_ended') {
        setOutcome({ kind: 'unsaved', code: error.code, message: UNSAVED, text });
        return;
      }
      const stopped = error.code === 'stopped';
      setOutcome({
        kind: stopped ? 'stopped' : 'refused',
        code: error.code,
        message: stopped ? STOPPED : error.message,
        text,
      });
      // The request goes back in the box, unless something new was typed meanwhile.
      setComposer((typed) => (typed.trim() === '' ? text : typed));
    },
    [show, fail],
  );

  /** Follows turn `turnId` from `first` (or, without it, from asking where it is) to its end. */
  const follow = useCallback(
    async (conversation: string, turnId: string, text: string, first: Response | null) => {
      const seen = { last: 0 };
      let response = first;
      for (let attempt = 0; attempt < WHERE_ATTEMPTS; attempt += 1) {
        if (active.current !== turnId) return;
        if (response) {
          const ended = await consume(turnId, response, seen);
          if (ended) {
            finish(conversation, turnId, text, ended);
            return;
          }
          update(turnId, (shown) => ({ ...shown, connection: 'lost' }));
        }
        response = null;
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, WHERE_EVERY_MS));
        try {
          const where = await studioRequest(
            client,
            `authoring/conversations/${conversation}/turns/${turnId}`,
            'GET',
            readTurnWhere,
          );
          if (where.status === 'saved') {
            await reload();
            finish(conversation, turnId, text, 'reloaded');
            return;
          }
          if (where.status !== 'running') {
            finish(conversation, turnId, text, 'unsaved');
            return;
          }
          if (where.streaming) {
            response = await relayFetch(
              client,
              `authoring/conversations/${conversation}/turns/${turnId}/events`,
              'GET',
              { accept: 'text/event-stream', lastEventId: seen.last },
            );
            if (!response.ok) {
              await response.body?.cancel();
              response = null;
            }
          }
        } catch (error) {
          if (error instanceof StudioRequestError && error.code === CONTEXT_CHANGED) {
            finish(conversation, turnId, text, { kind: 'error', error });
            return;
          }
          // Still unreachable: ask again.
        }
      }
      finish(conversation, turnId, text, 'unsaved');
    },
    [client, consume, finish, reload, update],
  );

  const send = useCallback(
    (text: string) => {
      const base = current.current();
      if (!base || text.trim() === '' || active.current) return;
      const conversation = base.conversation.id;
      const turnId = newTurnId();
      active.current = turnId;
      rememberTurn(conversation, { turnId, text });
      setOutcome(null);
      setComposer('');
      setWorking({
        turnId,
        text,
        status: 'Sending your request…',
        lines: [],
        preview: null,
        connection: 'live',
        stopping: false,
      });
      void (async () => {
        let response: Response | null = null;
        try {
          response = await relayFetch(
            client,
            `authoring/conversations/${conversation}/turns`,
            'POST',
            {
              body: {
                message: text,
                expectedVersion: base.conversation.version,
                turnId,
                ...(place === null ? {} : { place: { slot: place } }),
              },
              accept: 'text/event-stream',
            },
          );
        } catch {
          response = null;
        }
        await follow(conversation, turnId, text, response);
      })();
    },
    [client, follow, place],
  );

  const stop = useCallback(() => {
    const shown = working;
    const conversation = current.current()?.conversation.id;
    if (!shown || !conversation || shown.stopping) return;
    update(shown.turnId, (turn) => ({ ...turn, stopping: true, status: 'Stopping…' }));
    void (async () => {
      try {
        await studioRequest(
          client,
          `authoring/conversations/${conversation}/turns/${shown.turnId}/stop`,
          'POST',
          (value) => value,
        );
        // Stopped on the control plane: whatever the stream says next, nothing is saved.
        finish(conversation, shown.turnId, shown.text, {
          kind: 'error',
          error: new StudioRequestError('stopped', 409),
        });
      } catch (error) {
        // `turn_saved`: it finished first, and its events say so. Otherwise keep waiting.
        if (!(error instanceof StudioRequestError && error.code === 'turn_saved')) {
          update(shown.turnId, (turn) => ({ ...turn, stopping: false }));
        }
      }
    })();
  }, [client, finish, update, working]);

  const retry = useCallback(() => {
    const text = outcome?.text;
    if (text) send(text);
  }, [outcome, send]);

  /** A direct edit or an undo: one request, retried once with the same id if it was lost. */
  const editTurn = useCallback(
    async (body: Readonly<Record<string, unknown>>): Promise<boolean> => {
      const base = current.current();
      if (!base || active.current) return false;
      const path = `authoring/conversations/${base.conversation.id}/ops`;
      const request = { turnId: newTurnId(), expectedVersion: base.conversation.version, ...body };
      setEditing(true);
      setOutcome(null);
      try {
        for (let attempt = 0; ; attempt += 1) {
          try {
            show(await studioRequest(client, path, 'POST', readAuthoringView, { body: request }));
            return true;
          } catch (error) {
            const lost = error instanceof StudioRequestError && error.status === 0;
            if (lost && attempt === 0) continue;
            if (error instanceof StudioRequestError && error.code === CONTEXT_CHANGED) fail(error);
            else {
              setOutcome({
                kind: 'refused',
                code: error instanceof StudioRequestError ? error.code : '',
                message: error instanceof Error ? error.message : UNSAVED,
                text: null,
              });
            }
            return false;
          }
        }
      } finally {
        setEditing(false);
      }
    },
    [client, fail, show],
  );

  const edit = useCallback(
    (ops: Readonly<Record<string, unknown>>) => editTurn({ ops }),
    [editTurn],
  );
  const undo = useCallback(() => {
    const target = current.current()?.undo;
    return target ? editTurn({ undo: { turnId: target.turnId } }) : Promise.resolve(false);
  }, [editTurn]);

  // A reload while a turn was under way: find out where it is.
  useEffect(() => {
    if (!conversationId || active.current) return;
    const waiting = waitingTurn(conversationId);
    if (!waiting) return;
    active.current = waiting.turnId;
    setWorking({
      turnId: waiting.turnId,
      text: waiting.text,
      status: 'Checking on your last request…',
      lines: [],
      preview: null,
      connection: 'lost',
      stopping: false,
    });
    void follow(conversationId, waiting.turnId, waiting.text, null);
  }, [conversationId, follow]);

  return {
    working,
    outcome,
    editing,
    composer,
    setComposer,
    send,
    retry,
    stop,
    edit,
    undo,
    dismiss: () => setOutcome(null),
  };
}

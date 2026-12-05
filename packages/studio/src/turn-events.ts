// A Studio turn's events (E3-b) as the relay streams them (Server-Sent Events), where a turn is
// when the connection dropped, and the turn this tab was waiting for, kept in sessionStorage so a
// reload picks it up again. Event data is the relay's (checked by it); these readers only check
// what Studio shows. Changelog lines and status text are plain text.

import { readAuthoringView } from './read.ts';
import { isRecord } from './request.ts';
import type { AuthoringPreview, AuthoringView } from './types.ts';

export type TurnEvent =
  | { readonly id: number; readonly kind: 'status'; readonly text: string }
  | {
      readonly id: number;
      readonly kind: 'ops';
      readonly lines: readonly string[];
      readonly preview: AuthoringPreview | null;
    }
  | { readonly id: number; readonly kind: 'view'; readonly view: AuthoringView }
  | {
      readonly id: number;
      readonly kind: 'error';
      readonly code: string;
      readonly message: string | null;
    };

const isLines = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((line) => typeof line === 'string');

/** The relay's own preview shape (the view's `draft.preview`). */
function isPreview(value: unknown): value is AuthoringPreview {
  return isRecord(value) && typeof value['feature'] === 'string' && Array.isArray(value['pages']);
}

const readPreview = (value: unknown): AuthoringPreview | null => (isPreview(value) ? value : null);

/** One SSE frame as a turn event, or `undefined` for anything Studio does not show. */
export function readTurnEvent(id: number, name: string, data: unknown): TurnEvent | undefined {
  if (!isRecord(data)) return undefined;
  if (name === 'status' && typeof data['text'] === 'string') {
    return { id, kind: 'status', text: data['text'] };
  }
  if (name === 'ops' && isLines(data['lines'])) {
    return { id, kind: 'ops', lines: data['lines'], preview: readPreview(data['preview']) };
  }
  if (name === 'saved' || name === 'question' || name === 'unsupported') {
    const view = readAuthoringView(data['view']);
    return view ? { id, kind: 'view', view } : undefined;
  }
  if (name === 'error' && typeof data['code'] === 'string') {
    const message = data['message'];
    return {
      id,
      kind: 'error',
      code: data['code'],
      message: typeof message === 'string' ? message : null,
    };
  }
  return undefined;
}

/** The events of an SSE response, in order, until it ends (a read failure ends it too). */
export async function* turnEvents(response: Response): AsyncGenerator<TurnEvent> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffered = '';
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- a stream is read chunk by chunk
      const { done, value } = await reader.read();
      if (done) return;
      buffered += decoder.decode(value, { stream: true });
      let end = buffered.indexOf('\n\n');
      while (end >= 0) {
        const block = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        end = buffered.indexOf('\n\n');
        let id = 0;
        let name = 'message';
        let data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('id: ')) id = Number(line.slice(4));
          else if (line.startsWith('event: ')) name = line.slice(7);
          else if (line.startsWith('data: ')) data += line.slice(6);
        }
        if (data === '') continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          continue;
        }
        const event = readTurnEvent(Number.isSafeInteger(id) ? id : 0, name, parsed);
        if (event) yield event;
      }
    }
  } catch {
    // The connection dropped: the caller asks where the turn is.
  } finally {
    reader.releaseLock();
  }
}

/** Where a turn is, as the relay reports it. */
export interface TurnWhere {
  readonly status: 'running' | 'saved' | 'failed' | 'missing';
  readonly failure: string | null;
  /** Whether the host that answered still streams the turn's events. */
  readonly streaming: boolean;
}

export function readTurnWhere(value: unknown): TurnWhere | undefined {
  if (!isRecord(value)) return undefined;
  const { status, failure, streaming } = value;
  if (status !== 'running' && status !== 'saved' && status !== 'failed' && status !== 'missing') {
    return undefined;
  }
  return {
    status,
    failure: typeof failure === 'string' ? failure : null,
    streaming: streaming === true,
  };
}

/** The turn a tab was waiting for, per conversation. */
export interface WaitingTurn {
  readonly turnId: string;
  readonly text: string;
}

const KEY = 'eachform.studio.turn.';
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function session(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

export function rememberTurn(conversation: string, turn: WaitingTurn): void {
  try {
    session()?.setItem(KEY + conversation, JSON.stringify(turn));
  } catch {
    // Forget it: a reload then shows the conversation as saved.
  }
}

export function forgetTurn(conversation: string): void {
  try {
    session()?.removeItem(KEY + conversation);
  } catch {
    // Nothing to forget.
  }
}

export function waitingTurn(conversation: string): WaitingTurn | null {
  try {
    const value: unknown = JSON.parse(session()?.getItem(KEY + conversation) ?? 'null');
    return isRecord(value) &&
      typeof value['turnId'] === 'string' &&
      UUID.test(value['turnId']) &&
      typeof value['text'] === 'string'
      ? { turnId: value['turnId'], text: value['text'] }
      : null;
  } catch {
    return null;
  }
}

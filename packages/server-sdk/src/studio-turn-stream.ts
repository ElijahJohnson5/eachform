/**
 * The events of Studio turns that are running in this host (E3-b), as Server-Sent Events. A turn
 * runs independently of the browser request that started it: when the connection drops, the turn
 * goes on and saves, and the browser reattaches to its events (replayed from the start, or after
 * `Last-Event-ID`) while this host still has them. Another host, or a restarted one, has none:
 * the browser then asks the control plane where the turn is.
 *
 * Only the tenant and actor that started a turn, in its conversation, can reattach to it or stop
 * it here; any other request finds nothing.
 */
import type { JsonObject } from './json-data.ts';

/** Event names, in the order a turn emits them: progress, then exactly one outcome. */
export type TurnEventName = 'status' | 'ops' | 'saved' | 'question' | 'unsupported' | 'error';

export interface TurnEvent {
  readonly id: number;
  readonly name: TurnEventName;
  readonly data: JsonObject;
}

export interface TurnOwner {
  readonly tenant: string;
  readonly actor: string;
  readonly conversation: string;
}

export interface TurnStream {
  readonly turnId: string;
  readonly owner: TurnOwner;
  /** Aborts the model turn (Stop). Saving is not aborted: the control plane refuses it. */
  readonly abort: AbortController;
  readonly emit: (name: TurnEventName, data: JsonObject) => void;
  readonly end: () => void;
  readonly done: () => boolean;
  /** The outcome event, once the turn has one. */
  readonly outcome: () => TurnEvent | undefined;
  /** Resolves when the turn has ended. */
  readonly ended: Promise<void>;
}

export interface TurnStreams {
  /** A new turn's stream, or `undefined` when this host runs too many turns or this one already. */
  readonly open: (turnId: string, owner: TurnOwner) => TurnStream | undefined;
  /** The owner's running (or recently ended) turn. */
  readonly find: (turnId: string, owner: TurnOwner) => TurnStream | undefined;
  /** The turn's events as SSE, after event `after` (0: all). */
  readonly response: (stream: TurnStream, after: number) => Response;
  /**
   * The owner's turn's latest provisional preview (the last `ops` event's), for a live preview
   * of what the turn is changing (E4); `undefined` when there is none.
   */
  readonly latestPreview: (turnId: string, owner: TurnOwner) => JsonObject | undefined;
}

const OUTCOMES: ReadonlySet<TurnEventName> = new Set(['saved', 'question', 'unsupported', 'error']);
/** Turns one host streams at once. */
const MAX_STREAMS = 256;
/** How long an ended turn's events stay for a browser that reattaches. */
const KEEP_ENDED_MS = 60_000;
/** A comment line keeps proxies from closing a quiet stream. */
const KEEP_ALIVE_MS = 15_000;

const encoder = new TextEncoder();

function frame(event: TurnEvent): Uint8Array {
  return encoder.encode(
    `id: ${event.id}\nevent: ${event.name}\ndata: ${JSON.stringify(event.data)}\n\n`,
  );
}

const sameOwner = (a: TurnOwner, b: TurnOwner): boolean =>
  a.tenant === b.tenant && a.actor === b.actor && a.conversation === b.conversation;

interface Entry {
  readonly stream: TurnStream;
  readonly events: TurnEvent[];
  readonly listeners: Set<(event: TurnEvent | null) => void>;
}

export function createTurnStreams(options?: {
  readonly keepEndedMs?: number;
  readonly keepAliveMs?: number;
}): TurnStreams {
  const keepEndedMs = options?.keepEndedMs ?? KEEP_ENDED_MS;
  const keepAliveMs = options?.keepAliveMs ?? KEEP_ALIVE_MS;
  const entries = new Map<string, Entry>();

  function open(turnId: string, owner: TurnOwner): TurnStream | undefined {
    if (entries.has(turnId) || entries.size >= MAX_STREAMS) return undefined;
    const events: TurnEvent[] = [];
    const listeners = new Set<(event: TurnEvent | null) => void>();
    let finished = false;
    const { promise: ended, resolve: release } = Promise.withResolvers<void>();
    const stream: TurnStream = {
      turnId,
      owner,
      abort: new AbortController(),
      emit(name, data) {
        if (finished) return;
        if (name === 'ops') {
          // Only the latest provisional preview is kept for a reattaching browser.
          for (const [index, event] of events.entries()) {
            if (event.name === 'ops' && 'preview' in event.data) {
              const { preview: _dropped, ...rest } = event.data;
              events[index] = { ...event, data: rest };
            }
          }
        }
        const event: TurnEvent = { id: events.length + 1, name, data };
        events.push(event);
        for (const listener of listeners) listener(event);
        if (OUTCOMES.has(name)) stream.end();
      },
      end() {
        if (finished) return;
        finished = true;
        for (const listener of listeners) listener(null);
        listeners.clear();
        release();
        setTimeout(() => {
          if (entries.get(turnId)?.stream === stream) entries.delete(turnId);
        }, keepEndedMs).unref?.();
      },
      done: () => finished,
      outcome: () => events.findLast((event) => OUTCOMES.has(event.name)),
      ended,
    };
    entries.set(turnId, { stream, events, listeners });
    return stream;
  }

  function find(turnId: string, owner: TurnOwner): TurnStream | undefined {
    const entry = entries.get(turnId);
    return entry && sameOwner(entry.stream.owner, owner) ? entry.stream : undefined;
  }

  function response(stream: TurnStream, after: number): Response {
    const entry = entries.get(stream.turnId);
    let detach: (() => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const events = entry?.events ?? [];
        for (const event of events) if (event.id > after) controller.enqueue(frame(event));
        if (!entry || stream.done()) {
          controller.close();
          return;
        }
        const keepAlive = setInterval(() => {
          controller.enqueue(encoder.encode(': keep-alive\n\n'));
        }, keepAliveMs);
        keepAlive.unref?.();
        const listener = (event: TurnEvent | null) => {
          if (event) {
            controller.enqueue(frame(event));
            return;
          }
          clearInterval(keepAlive);
          controller.close();
        };
        entry.listeners.add(listener);
        detach = () => {
          clearInterval(keepAlive);
          entry.listeners.delete(listener);
        };
      },
      // The browser went away: the turn goes on.
      cancel() {
        detach?.();
      },
    });
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-accel-buffering': 'no',
      },
    });
  }

  function latestPreview(turnId: string, owner: TurnOwner): JsonObject | undefined {
    const entry = entries.get(turnId);
    if (!entry || !sameOwner(entry.stream.owner, owner)) return undefined;
    const preview = entry.events.findLast(
      (event) => event.name === 'ops' && 'preview' in event.data,
    )?.data['preview'];
    return typeof preview === 'object' && preview !== null && !Array.isArray(preview)
      ? preview
      : undefined;
  }

  return { open, find, response, latestPreview };
}

/**
 * Model turns running in the engine process (E3, ADR-0029). The relay starts a turn with its
 * browser-made id; the turn runs here, bounded by the deadline, the tool-call cap (the engine's
 * own) and a token cap metered from the adapter's usage reports, and records its provisional
 * events (`status`, `ops`) and then exactly one result: the engine's answer (`save` or
 * `refuse`), or `failed` with why (`stopped`, `timeout`, `budget`, `unavailable`). The relay
 * reads them by long-polling (`events`) and commits a `save` itself: nothing here talks to the
 * control plane, and nothing provisional is ever saved.
 *
 * Starting the same turn id again is idempotent (the running turn's state, never a second turn).
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import type {
  AuthoringConversation,
  AuthoringResponse,
  AuthoringStreamEvent,
  StudioAuthoring,
} from '@eachform/server/studio';

import type { AdapterUsage } from '../adapter.ts';
import { TURN_TIMEOUT_MS } from './config.ts';

/** How long an ended turn's events and result stay for the relay. */
const KEEP_ENDED_MS = 60_000;
/** Events one turn records (a tool turn has at most a few dozen). */
const MAX_EVENTS = 512;

export type TurnFailure = 'stopped' | 'timeout' | 'budget' | 'unavailable';

/** One provisional event, numbered from 1. */
export type TurnEvent = { readonly id: number } & AuthoringStreamEvent;

export type TurnResult =
  | AuthoringResponse
  | { readonly kind: 'failed'; readonly code: TurnFailure };

export interface TurnInput {
  readonly turnId: string;
  readonly conversation: AuthoringConversation;
  readonly message: string;
  readonly expectedVersion: number;
  readonly place?: string;
}

export interface TurnState {
  readonly events: readonly TurnEvent[];
  readonly result: TurnResult | null;
}

interface Turn {
  readonly events: TurnEvent[];
  result: TurnResult | null;
  failure: TurnFailure | null;
  readonly abort: AbortController;
  readonly waiters: Set<() => void>;
  tokens: number;
}

/** Attributes a model call's usage to the turn it ran in (the adapter reports it out of band). */
export interface UsageMeter {
  readonly onUsage: (usage: AdapterUsage) => void;
  readonly run: <T>(turn: { add: (tokens: number) => void }, work: () => Promise<T>) => Promise<T>;
}

export function createUsageMeter(): UsageMeter {
  const current = new AsyncLocalStorage<{ add: (tokens: number) => void }>();
  return {
    onUsage(usage) {
      current.getStore()?.add(usage.inputTokens + usage.outputTokens);
    },
    run: (turn, work) => current.run(turn, work),
  };
}

export interface TurnRegistry {
  /** `started`, `running` (already known), or `busy` (too many turns). */
  readonly start: (input: TurnInput) => 'started' | 'running' | 'busy';
  /** Events after `after` and the result, once there is something new or `waitMs` passed. */
  readonly poll: (turnId: string, after: number, waitMs: number) => Promise<TurnState | undefined>;
  /** Stops a running turn; `false` when there is no such turn. */
  readonly stop: (turnId: string) => boolean;
  /** Stops every turn (shutdown). */
  readonly close: () => void;
}

export interface TurnRegistryOptions {
  readonly engine: StudioAuthoring;
  readonly maxTurns: number;
  readonly maxTurnTokens: number;
  readonly meter: UsageMeter;
  readonly turnTimeoutMs?: number;
  readonly log?: (event: string, fields: Readonly<Record<string, string | number>>) => void;
}

export function createTurnRegistry(options: TurnRegistryOptions): TurnRegistry {
  const turns = new Map<string, Turn>();
  const timeoutMs = options.turnTimeoutMs ?? TURN_TIMEOUT_MS;

  function wake(turn: Turn): void {
    for (const waiter of turn.waiters) waiter();
    turn.waiters.clear();
  }

  function finish(turnId: string, turn: Turn, result: TurnResult): void {
    if (turn.result) return;
    turn.result = result;
    wake(turn);
    options.log?.('studio.engine.turn_ended', {
      outcome: result.kind === 'failed' ? result.code : result.kind,
      events: turn.events.length,
      tokens: turn.tokens,
    });
    setTimeout(() => {
      if (turns.get(turnId) === turn) turns.delete(turnId);
    }, KEEP_ENDED_MS).unref();
  }

  function fail(turn: Turn, code: TurnFailure): void {
    turn.failure ??= code;
    turn.abort.abort();
  }

  async function run(input: TurnInput, turn: Turn): Promise<void> {
    const timer = setTimeout(() => fail(turn, 'timeout'), timeoutMs);
    timer.unref();
    const onEvent = (event: AuthoringStreamEvent): void => {
      if (turn.result || turn.events.length >= MAX_EVENTS) return;
      turn.events.push({ id: turn.events.length + 1, ...event });
      wake(turn);
    };
    const meter = {
      add(tokens: number) {
        turn.tokens += tokens;
        if (turn.tokens > options.maxTurnTokens) fail(turn, 'budget');
      },
    };
    let result: TurnResult;
    try {
      const answer = await options.meter.run(meter, () =>
        options.engine.respond({
          conversation: input.conversation,
          message: input.message,
          expectedVersion: input.expectedVersion,
          ...(input.place === undefined ? {} : { place: input.place }),
          signal: turn.abort.signal,
          onEvent,
        }),
      );
      // A stopped, timed-out or over-budget turn never yields a draft, whatever came back.
      result = turn.failure ? { kind: 'failed', code: turn.failure } : answer;
    } catch {
      result = { kind: 'failed', code: turn.failure ?? 'unavailable' };
    } finally {
      clearTimeout(timer);
    }
    finish(input.turnId, turn, result);
  }

  function state(turn: Turn, after: number): TurnState {
    return { events: turn.events.filter((event) => event.id > after), result: turn.result };
  }

  return {
    start(input) {
      if (turns.has(input.turnId)) return 'running';
      const running = [...turns.values()].filter((turn) => turn.result === null).length;
      if (running >= options.maxTurns) return 'busy';
      const turn: Turn = {
        events: [],
        result: null,
        failure: null,
        abort: new AbortController(),
        waiters: new Set(),
        tokens: 0,
      };
      turns.set(input.turnId, turn);
      void run(input, turn);
      return 'started';
    },

    async poll(turnId, after, waitMs) {
      const turn = turns.get(turnId);
      if (!turn) return undefined;
      if (turn.result || turn.events.some((event) => event.id > after) || waitMs <= 0) {
        return state(turn, after);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, waitMs);
        timer.unref();
        function done(): void {
          clearTimeout(timer);
          turn?.waiters.delete(done);
          resolve();
        }
        turn.waiters.add(done);
      });
      return state(turn, after);
    },

    stop(turnId) {
      const turn = turns.get(turnId);
      if (!turn) return false;
      if (!turn.result) fail(turn, 'stopped');
      return true;
    },

    close() {
      for (const turn of turns.values()) if (!turn.result) fail(turn, 'stopped');
    },
  };
}

/** A turn's state as the `events` answer carries it. */
export function stateJson(state: TurnState): unknown {
  return { events: state.events, done: state.result !== null, result: state.result };
}

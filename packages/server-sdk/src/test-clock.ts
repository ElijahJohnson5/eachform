/**
 * Test-only control of the SDK's deadline clock (`clock.ts`; policy: `docs/testing.md`, "How we
 * test timing"). Used by this package's tests and the vitest setup file; hosts get
 * `useManualDeadlines()` (this module's {@link installManualDeadlines}), `useRealDeadlines()` and
 * {@link ManualClock} from `@adaptive/server/testing`.
 *
 * `vitest.setup.ts` installs a fresh {@link ManualClock} before every test, so an SDK deadline
 * (a guard's 100 ms, a resource timeout, the warm-up bound) expires only when the test calls
 * {@link ManualClock.advance}. A test about a timeout holds the slow side (a fake runtime reply, a
 * resource) and advances past the deadline; every other test is immune to machine load.
 */

import { setDeadlineClockForTesting } from './clock.ts';
import type { Clock } from './clock.ts';

/** A clock that moves only when told to. */
export interface ManualClock extends Clock {
  /** Moves time forward by `ms`, firing every timer that falls due, in due order. */
  advance(ms: number): void;
  /** Timers armed and not yet fired or cancelled. */
  readonly pending: number;
}

/** A manual clock starting at `start` (by default the current wall time). */
export function manualClock(start: number = Date.now()): ManualClock {
  let now = start;
  let sequence = 0;
  const timers = new Map<number, { readonly due: number; readonly fire: () => void }>();
  return {
    now: () => now,
    after(ms, fire) {
      sequence += 1;
      const id = sequence;
      timers.set(id, { due: now + Math.max(0, ms), fire });
      return () => {
        timers.delete(id);
      };
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next: [number, { readonly due: number; readonly fire: () => void }] | undefined;
        for (const entry of timers) {
          if (entry[1].due <= target && (next === undefined || entry[1].due < next[1].due)) {
            next = entry;
          }
        }
        if (next === undefined) break;
        timers.delete(next[0]);
        now = Math.max(now, next[1].due);
        next[1].fire();
      }
      now = target;
    },
    get pending() {
      return timers.size;
    },
  };
}

let installed: ManualClock | undefined;

/** Installs a fresh manual clock for the SDK's deadlines and returns it. */
export function installManualDeadlines(): ManualClock {
  installed = manualClock();
  setDeadlineClockForTesting(installed);
  return installed;
}

/** The manual clock installed for the current test. Throws if the test uses real deadlines. */
export function deadlines(): ManualClock {
  if (installed === undefined) {
    throw new Error('no manual deadline clock installed (useRealDeadlines() was called)');
  }
  return installed;
}

/**
 * Switches the current test to the system clock: for latency checks (strict timing suite) and
 * for code under test that runs in another process.
 */
export function useRealDeadlines(): void {
  installed = undefined;
  setDeadlineClockForTesting(undefined);
}

/** Whether the strict timing suite is running (`mise run test:timing`). */
export const STRICT_TIMING: boolean = process.env['ADAPTIVE_STRICT_TIMING'] === '1';

/** How long a test may take before it counts as hung (also vitest's `testTimeout`). */
export const NOT_HUNG_MS = 30_000;

/**
 * A wall-clock bound for a latency claim: `strictMs` in the strict timing suite (quiet machine,
 * serial), otherwise only "not hung". The test's other assertions must prove the property itself.
 */
export function wallBound(strictMs: number): number {
  return STRICT_TIMING ? strictMs : NOT_HUNG_MS;
}

/** A promise and its resolver, for holding a fake reply until the test releases it. */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

/** Creates a {@link Deferred}. */
export function deferred<T = void>(): Deferred<T> {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return {
    promise,
    resolve: (value) => resolve?.(value),
  };
}

/**
 * Waits in real time until exactly `count` deadline timers are armed, i.e. the other work in
 * flight (a concurrent resource call, a response being parsed) has finished, so that advancing
 * the clock expires only what the test holds. Fails after 30 s.
 */
export async function untilPending(count: number): Promise<void> {
  const started = performance.now();
  while (deadlines().pending !== count) {
    if (performance.now() - started > NOT_HUNG_MS) {
      throw new Error(`${deadlines().pending} deadline timers armed, expected ${count}`);
    }
    // oxlint-disable-next-line no-await-in-loop -- polling in real time
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

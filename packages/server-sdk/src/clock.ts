/**
 * The clock the SDK measures its own deadlines with: guard and runtime-call deadlines, the
 * connection warm-up bound, health probe and action timeouts. Production always uses the system
 * clock ({@link systemClock}); only the test-only entry point `@adaptive/server/testing`
 * (`useManualDeadlines()`) can change it.
 *
 * Tests swap it (`test-clock.ts`) so that a deadline expires when the test advances time, not when
 * a loaded machine happens to be slow (`docs/testing.md`, "How we test timing"). Wire timestamps
 * (request signing, record expiry) never use it: they must be real time.
 */

/** Milliseconds comparable with `Date.now()`, and one-shot timers on the same time base. */
export interface Clock {
  now(): number;
  /** Runs `fire` once, `ms` from now; returns a function that cancels it. */
  after(ms: number, fire: () => void): () => void;
}

/** `Date.now()` and `setTimeout`. */
export const systemClock: Clock = {
  now: () => Date.now(),
  after: (ms, fire) => {
    const timer = setTimeout(fire, ms);
    return () => clearTimeout(timer);
  },
};

let current: Clock = systemClock;

/** The clock deadlines are measured with. */
export function deadlineClock(): Clock {
  return current;
}

/**
 * Test-only: replaces the deadline clock for this module instance (each vitest file has its own),
 * or restores the system clock with `undefined`. Reached from outside the package only through
 * `@adaptive/server/testing`.
 */
export function setDeadlineClockForTesting(clock: Clock | undefined): void {
  current = clock ?? systemClock;
}

/** Small async helpers shared by the browser routes and the action path. */

import { deadlineClock } from './clock.ts';

/**
 * Runs `work` with an AbortSignal that fires after `timeoutMs`; rejects with `onTimeout()` when
 * the deadline wins. A late rejection of `work` is swallowed (never unhandled).
 */
export async function withTimeout<T>(
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
  onTimeout: () => Error,
): Promise<T> {
  const controller = new AbortController();
  let cancelTimer: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    cancelTimer = deadlineClock().after(timeoutMs, () => {
      controller.abort();
      reject(onTimeout());
    });
  });
  const running = work(controller.signal);
  running.catch(() => undefined);
  try {
    return await Promise.race([running, timeout]);
  } finally {
    cancelTimer?.();
  }
}

/** Runs at most `max` tasks at once; the rest wait in order. A finished task hands its slot on. */
export class Limiter {
  readonly #max: number;
  #active = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(max: number) {
    this.#max = max;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#active < this.#max) {
      this.#active += 1;
    } else {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    }
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#active -= 1;
    }
  }
}

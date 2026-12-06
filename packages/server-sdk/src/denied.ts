/**
 * A refusal with a reason the person can act on (an access class's `authorize`), e.g. "This job is
 * completed, so nothing new can be added to it.": the browser shows it next to the form instead
 * of a generic "This request is not allowed.". Only {@link denied} creates one; the SDK checks the
 * brand, so any other value is still a plain refusal. Returning `false` stays a refusal too.
 */
export class Denied {
  readonly #reason: string;

  private constructor(reason: string) {
    this.#reason = reason;
  }

  /** @internal Creates a refusal; use {@link denied}. */
  static of(reason: string): Denied {
    return new Denied(reason);
  }

  /** Whether `value` is a refusal made by {@link denied}. */
  static is(value: unknown): value is Denied {
    return typeof value === 'object' && value !== null && #reason in value;
  }

  /** The reason, plain text: one sentence for the person who asked. */
  get reason(): string {
    return this.#reason;
  }
}

/** The longest reason shown; a longer one is cut at a word. */
export const MAX_DENIED_REASON = 200;

/**
 * Refuses with `reason`, shown to the person who asked (plain text, one line, at most
 * {@link MAX_DENIED_REASON} characters). Say what is true and what they can do, never why
 * internally; the reason is the host's own words and the SDK does not translate it.
 *
 * ```ts
 * authorize: async ({ host, anchor, operation }) => {
 *   const job = await jobFor(host, anchor);
 *   if (job === null) return false;
 *   if (operation !== 'read' && job.status === 'completed') {
 *     return denied('This job is completed, so nothing new can be added to it.');
 *   }
 *   return true;
 * },
 * ```
 *
 * @throws {TypeError} if `reason` is empty after trimming
 */
export function denied(reason: string): Denied {
  const line = reason.replaceAll(/[\p{Cc}\s]+/gu, ' ').trim();
  if (line === '') throw new TypeError('denied() needs a reason');
  if (line.length <= MAX_DENIED_REASON) return Denied.of(line);
  const cut = line.slice(0, MAX_DENIED_REASON - 1);
  const space = cut.lastIndexOf(' ');
  return Denied.of(`${space > 0 ? cut.slice(0, space) : cut}…`);
}

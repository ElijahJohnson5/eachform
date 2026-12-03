/**
 * An authorization grant that carries what `authorize` loaded to `resolve` (integration report
 * F12), so a resource reads its record once. Only {@link authorized} creates one; the SDK checks
 * the brand, so a plain object or any other truthy value returned by `authorize` is still "not
 * authorized".
 */
export class Authorized<T> {
  readonly #value: T;

  private constructor(value: T) {
    this.#value = value;
  }

  /** @internal Creates a grant; use {@link authorized}. */
  static grant<T>(value: T): Authorized<T> {
    return new Authorized(value);
  }

  /** Whether `value` is a grant made by {@link authorized} (ergonomic brand check). */
  static is(value: unknown): value is Authorized<unknown> {
    return typeof value === 'object' && value !== null && #value in value;
  }

  /** The value `authorize` loaded. */
  get value(): T {
    return this.#value;
  }
}

/**
 * Allows a resource call and hands `value` to its `resolve` as `authorized`:
 *
 * ```ts
 * authorize: async ({ host, input }) => {
 *   const job = await getJobForActor(db, host, input.jobId); // the host's own access rule
 *   return job === null ? false : authorized(job);
 * },
 * resolve: ({ authorized: job }) => toJobView(job),
 * ```
 */
export function authorized<T>(value: T): Authorized<T> {
  return Authorized.grant(value);
}

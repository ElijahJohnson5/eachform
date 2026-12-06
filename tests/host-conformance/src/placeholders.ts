/**
 * Placeholders in expected values (`protocol/fixtures/host-sdk/README.md`, "Placeholders"): the
 * values an SDK draws fresh per call (trace ids, nonces, timestamps, diagnostic ids) are written
 * as `<name>` strings, which {@link mismatches} accepts for any well-formed value. `<traceId>`
 * binds on first use, so every `<traceId>` of one case must be the same value.
 */

/** What each placeholder accepts. `<any>` accepts any present value. */
const PATTERNS: Readonly<Record<string, RegExp | undefined>> = {
  '<traceId>': /^[0-9a-f]{32}$/u,
  '<traceId2>': /^[0-9a-f]{32}$/u,
  '<traceId3>': /^[0-9a-f]{32}$/u,
  '<nonce>': /^[0-9a-f]{32}$/u,
  '<diagnosticId>': /^[0-9a-f]{32}$/u,
  '<timestamp>': /^(0|[1-9][0-9]{0,15})$/u,
  '<signature>': /^v1=[0-9a-f]{64}$/u,
  // A protocol `timestamp` (`toISOString` output) and a calendar day the SDK took from its clock.
  '<instant>': /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/u,
  '<day>': /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u,
  '<any>': undefined,
  // A Unix time in milliseconds the SDK took from its clock (idempotency and journal entries).
  '<epochMs>': undefined,
};

/** The smallest number `<epochMs>` accepts (2001-09-09), so a duration or count never passes. */
export const MIN_EPOCH_MS = 1_000_000_000_000;

/** Whether `value` is a Unix time in milliseconds (`<epochMs>`). */
export function isEpochMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= MIN_EPOCH_MS;
}

/**
 * Placeholders that bind: every `<traceId>` of one case is the same value (`<traceId2>` and
 * `<traceId3>` for a call that sends requests under several trace ids).
 */
const BINDING: ReadonlySet<string> = new Set(['<traceId>', '<traceId2>', '<traceId3>']);

export function isPlaceholder(value: unknown): value is string {
  return typeof value === 'string' && Object.hasOwn(PATTERNS, value);
}

/** Values bound to placeholders while matching one case. */
export type Bindings = Map<string, unknown>;

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Where `actual` differs from `expected` (JSON values with placeholders), as a list of JSON
 * Pointer-ish paths with what was expected; empty when it matches. Numbers compare by value.
 */
export function mismatches(
  expected: unknown,
  actual: unknown,
  bindings: Bindings,
  path = '',
): string[] {
  if (isPlaceholder(expected)) {
    if (actual === undefined) return [`${path}: missing (expected ${expected})`];
    if (expected === '<epochMs>' && !isEpochMs(actual)) {
      return [`${path}: ${JSON.stringify(actual)} is not a <epochMs>`];
    }
    const pattern = PATTERNS[expected];
    if (pattern !== undefined && !(typeof actual === 'string' && pattern.test(actual))) {
      return [`${path}: ${JSON.stringify(actual)} is not a ${expected}`];
    }
    if (BINDING.has(expected)) {
      if (bindings.has(expected) && bindings.get(expected) !== actual) {
        return [`${path}: ${JSON.stringify(actual)} is not the ${expected} seen before`];
      }
      bindings.set(expected, actual);
    }
    return [];
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual))
      return [`${path}: expected an array, got ${JSON.stringify(actual)}`];
    if (actual.length !== expected.length) {
      return [`${path}: expected ${expected.length} items, got ${actual.length}`];
    }
    return expected.flatMap((item, index) =>
      mismatches(item, actual[index], bindings, `${path}/${index}`),
    );
  }
  if (isObject(expected)) {
    if (!isObject(actual)) return [`${path}: expected an object, got ${JSON.stringify(actual)}`];
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    return [...keys].toSorted().flatMap((key) => {
      if (!Object.hasOwn(expected, key)) return [`${path}/${key}: unexpected member`];
      return mismatches(expected[key], actual[key], bindings, `${path}/${key}`);
    });
  }
  // Object.is: a negative zero is not the zero a JSON file can hold.
  return Object.is(expected, actual)
    ? []
    : [`${path}: expected ${JSON.stringify(expected)}, got ${describe(actual)}`];
}

function describe(value: unknown): string {
  return Object.is(value, -0) ? '-0' : JSON.stringify(value);
}

/**
 * `value` with every string equal to a key of `replacements` replaced by its placeholder, the
 * value of every member named in `members` (at any depth) by that member's placeholder, and every
 * number in `epochs` by `<epochMs>`: how the generator turns an observed value into an
 * expectation.
 */
export function mask(
  value: unknown,
  replacements: ReadonlyMap<string, string>,
  members: ReadonlyMap<string, string> = new Map(),
  epochs: ReadonlySet<number> = new Set(),
): unknown {
  if (typeof value === 'string') return replacements.get(value) ?? value;
  if (typeof value === 'number') return epochs.has(value) ? '<epochMs>' : value;
  if (Array.isArray(value)) return value.map((item) => mask(item, replacements, members, epochs));
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const placeholder = members.get(key);
        return [
          key,
          placeholder !== undefined && item !== undefined
            ? placeholder
            : mask(item, replacements, members, epochs),
        ];
      }),
    );
  }
  return value;
}

/** `value` with each placeholder replaced by its bound value (for re-deriving exact bytes). */
export function substitute(value: unknown, values: ReadonlyMap<string, unknown>): unknown {
  if (isPlaceholder(value)) return values.has(value) ? values.get(value) : value;
  if (Array.isArray(value)) return value.map((item) => substitute(item, values));
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, substitute(item, values)]),
    );
  }
  return value;
}

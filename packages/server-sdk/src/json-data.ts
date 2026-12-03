/** A JSON value in the protocol profile (protocol/README.md, "JSON profile"). */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

/** A JSON object in the protocol profile. */
export type JsonObject = { [key: string]: JsonValue };

/** Why a host value is not protocol JSON. `path` is a JSON Pointer; it never contains values. */
export class NotJsonError extends Error {
  readonly path: string;
  /** `too_deep` for nesting beyond the limit (or a cycle), `not_json` otherwise. */
  readonly code: 'not_json' | 'too_deep';

  constructor(path: string, problem: string, code: 'not_json' | 'too_deep' = 'not_json') {
    super(`${path || '/'}: ${problem}`);
    this.name = 'NotJsonError';
    this.path = path;
    this.code = code;
  }
}

/** Deepest nesting {@link toJsonData} accepts. Every protocol document allows at most 64. */
export const MAX_JSON_DEPTH = 64;

function pointer(path: string, key: string | number): string {
  return `${path}/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

/**
 * Returns a deep copy of `value` that is plain protocol JSON, or throws {@link NotJsonError}.
 *
 * The copy is detached from the caller, so validating it and then serializing it cannot race
 * with a caller that mutates its object meanwhile.
 *
 * - Accepts `null`, booleans, finite numbers, strings, arrays and plain objects (prototype
 *   `Object.prototype` or `null`).
 * - **Rejects lone surrogates** (the JSON profile forbids them; the runtime would reject the
 *   whole document). They are not replaced with U+FFFD: silently changing business data that a
 *   guard decides on, or that a user sees, is worse than failing closed.
 * - Rejects non-finite numbers, bigints, functions, symbols, `undefined` array items, class
 *   instances (`Date`, `Map`, `Buffer`, ...), cycles and nesting deeper than `maxDepth`.
 * - Drops object members whose value is `undefined`, as `JSON.stringify` does, so optional
 *   TypeScript properties work naturally.
 * - `-0` becomes `0`, as in canonical JSON. `__proto__` is copied as an ordinary member.
 */
export function toJsonData(value: unknown, maxDepth: number = MAX_JSON_DEPTH): JsonValue {
  return copy(value, '', 0, maxDepth);
}

function copy(value: unknown, path: string, depth: number, maxDepth: number): JsonValue {
  if (value === null) return null;
  switch (typeof value) {
    case 'boolean':
      return value;
    case 'number':
      if (!Number.isFinite(value)) throw new NotJsonError(path, 'number is not finite');
      return value === 0 ? 0 : value;
    case 'string':
      if (!value.isWellFormed()) throw new NotJsonError(path, 'string contains a lone surrogate');
      return value;
    case 'object':
      break;
    default:
      throw new NotJsonError(path, `${typeof value} is not a JSON value`);
  }
  if (depth + 1 > maxDepth)
    throw new NotJsonError(path, `nesting deeper than ${maxDepth}`, 'too_deep');
  if (Array.isArray(value)) {
    return value.map((item: unknown, index) => {
      if (item === undefined) throw new NotJsonError(pointer(path, index), 'undefined array item');
      return copy(item, pointer(path, index), depth + 1, maxDepth);
    });
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new NotJsonError(path, 'not a plain object');
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new NotJsonError(path, 'object has symbol keys');
  }
  const entries: [string, JsonValue][] = [];
  for (const [key, member] of Object.entries(value)) {
    if (!key.isWellFormed()) throw new NotJsonError(path, 'member name contains a lone surrogate');
    if (member === undefined) continue;
    entries.push([key, copy(member, pointer(path, key), depth + 1, maxDepth)]);
  }
  // Object.fromEntries defines own data properties, so `__proto__` stays an ordinary member.
  return Object.fromEntries(entries);
}

/** `true` for a non-null, non-array object. */
export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

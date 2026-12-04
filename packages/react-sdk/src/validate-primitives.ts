// Validation results and the primitive checks every validator builds on: types, bounds, keys,
// enums, patterns and messages.

import { LIMITS, MESSAGE_PATTERN } from './protocol.ts';
import type { JsonObject, JsonValue } from './protocol.ts';

/** Why a document was rejected. Stable identifiers, safe to log. */
export type ValidationCode =
  | 'bad_type'
  | 'unknown_key'
  | 'missing_field'
  | 'bad_enum'
  | 'bad_string'
  | 'bad_number'
  | 'bad_bind'
  | 'bad_condition'
  | 'bad_protocol'
  | 'too_many_nodes'
  | 'too_deep'
  | 'condition_too_deep'
  | 'too_large'
  /** An array or map over its bound (stack children, rows, conditions, data keys, inputs). */
  | 'too_many_items'
  | 'too_many_panels'
  /** A `data.<key>` binding names a key the tree's `data` does not declare. */
  | 'undeclared_data'
  /** A panel's `data` keys differ from its tree's declared keys. */
  | 'data_mismatch'
  /** Two panels of one response share (feature, panelId). */
  | 'duplicate_panel'
  /** Two forms of one tree share an id, or two fields of one form share a name. */
  | 'duplicate_id'
  /**
   * A node or binding outside the place it may appear: a field outside a form, a form inside a
   * form or a list item, a button inside a form, `item.*` outside a list item, `form.*` outside a
   * form's `thenAction.input`.
   */
  | 'bad_scope';

export interface ValidationFailure {
  readonly ok: false;
  readonly code: ValidationCode;
  /** Location of the problem, e.g. `/root/children/2/tone`. Never contains data values. */
  readonly path: string;
  readonly message: string;
}

export type ValidationResult<T> = { readonly ok: true; readonly value: T } | ValidationFailure;

export class Invalid extends Error {
  readonly code: ValidationCode;
  readonly path: string;

  constructor(code: ValidationCode, path: string, message: string) {
    super(message);
    this.code = code;
    this.path = path;
  }
}

export function run<T>(check: () => T): ValidationResult<T> {
  try {
    return { ok: true, value: check() };
  } catch (error) {
    if (error instanceof Invalid) {
      return { ok: false, code: error.code, path: error.path || '/', message: error.message };
    }
    // Anything else (e.g. a getter throwing on a non-JSON value) is still just an invalid input.
    return { ok: false, code: 'bad_type', path: '/', message: 'value is not plain JSON' };
  }
}

export type PlainObject = Readonly<Record<string, unknown>>;

/** Nesting bound for free-form JSON (panel data, slot context) checked in the browser. */
const MAX_JSON_DEPTH = 64;

/** A JSON object: not null, not an array, prototype `Object.prototype` or `null`. */
export function isPlainObject(value: unknown): value is PlainObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (depth > MAX_JSON_DEPTH) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item, depth + 1));
  return isPlainObject(value) && Object.values(value).every((item) => isJsonValue(item, depth + 1));
}

/** Deep check: a plain object whose values are all JSON (finite numbers, no cycles, depth-bounded). */
export function isJsonObject(value: unknown): value is JsonObject {
  return isPlainObject(value) && isJsonValue(value, 1);
}

export function object(value: unknown, path: string, what: string): PlainObject {
  if (!isPlainObject(value)) throw new Invalid('bad_type', path, `${what} must be an object`);
  return value;
}

export function array(value: unknown, path: string, what: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Invalid('bad_type', path, `${what} must be an array`);
  return value;
}

/** An array of at most `max` items. */
export function bounded(
  value: unknown,
  path: string,
  what: string,
  max: number,
): readonly unknown[] {
  const items = array(value, path, what);
  if (items.length > max) throw new Invalid('too_many_items', path, `at most ${max} ${what}`);
  return items;
}

/** An object of at most `max` members whose names match `pattern` (at most 64 characters). */
export function boundedMap(
  value: unknown,
  path: string,
  what: string,
  max: number,
  pattern: RegExp,
): PlainObject {
  const map = object(value, path, what);
  const names = Object.keys(map);
  if (names.length > max) throw new Invalid('too_many_items', path, `at most ${max} ${what} keys`);
  for (const name of names) {
    // The name may be hostile text: report the map, not the name.
    if (name.length > LIMITS.maxIdLength || !pattern.test(name)) {
      throw new Invalid('bad_string', path, `invalid ${what} key`);
    }
  }
  return map;
}

/** Rejects keys outside `allowed` and missing `required` keys. */
export function keys(
  value: PlainObject,
  path: string,
  required: readonly string[],
  optional: readonly string[],
): void {
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) {
      // The key itself may be hostile text: report its position, not its content.
      throw new Invalid('unknown_key', path, 'unexpected property');
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      throw new Invalid('missing_field', `${path}/${key}`, `missing required property "${key}"`);
    }
  }
}

export function enumValue<T extends string>(
  value: unknown,
  path: string,
  allowed: readonly T[],
): T {
  const match = allowed.find((candidate) => candidate === value);
  if (match === undefined) {
    throw new Invalid('bad_enum', path, `must be one of ${allowed.join(', ')}`);
  }
  return match;
}

/** For exhaustive switches: the type checker proves this is never called. */
export function unreachable(value: never): never {
  throw new Invalid('bad_type', '/', `unexpected ${String(value)}`);
}

export function patterned(
  value: unknown,
  path: string,
  pattern: RegExp,
  maxLength: number,
): string {
  if (typeof value !== 'string' || value.length > maxLength || !pattern.test(value)) {
    throw new Invalid('bad_string', path, 'invalid identifier');
  }
  return value;
}

export function codePointLength(value: string): number {
  let count = 0;
  // Iterating a string yields code points, so a surrogate pair counts once.
  for (const _ of value) count += 1;
  return count;
}

/** A user-visible string under the protocol `message` rules (≤ 500 code points, no controls). */
export function messageString(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new Invalid('bad_type', path, 'must be a string');
  // JSON.parse lets an escaped lone surrogate through; the protocol's parse stage rejects it.
  if (!value.isWellFormed()) throw new Invalid('bad_string', path, 'contains a lone surrogate');
  if (codePointLength(value) > LIMITS.maxStringCodePoints) {
    throw new Invalid('bad_string', path, `longer than ${LIMITS.maxStringCodePoints} characters`);
  }
  if (!MESSAGE_PATTERN.test(value)) {
    throw new Invalid('bad_string', path, 'contains a forbidden control or format character');
  }
  return value;
}

/** Whether `value` is a string under the protocol `message` rules, safe to show as text. */
export function isMessage(value: unknown): value is string {
  try {
    messageString(value, '');
    return true;
  } catch {
    return false;
  }
}

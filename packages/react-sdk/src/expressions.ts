/**
 * Evaluation of validated expressions and conditions, with the renderer rules of
 * `protocol/README.md` ("UI trees"). Nothing here runs code: a binding is a walk over own members
 * of plain JSON objects, and conditions are a fixed set of comparisons.
 */

import type { Condition, Expression, JsonObject, JsonValue } from './protocol.ts';

/**
 * What `{ bind }` paths resolve against: `data.*` (resource outputs and records), `slot.*` (slot
 * context) and, inside a list item, `item.*` (the current element of the list's array).
 */
export interface Scope {
  readonly data: JsonObject;
  readonly slot: JsonObject;
  /** The current list item; absent outside lists. */
  readonly item?: JsonValue;
}

function rootOf(name: string | undefined, scope: Scope): JsonValue {
  switch (name) {
    case 'data':
      return scope.data;
    case 'slot':
      return scope.slot;
    case 'item':
      return scope.item ?? null;
    default:
      // `form.*` (submitted values, server-side only) and anything else: never rendered.
      return null;
  }
}

/** A value that can be displayed. Objects and arrays display as nothing, like `null`. */
export type Scalar = string | number | boolean | null;

/** A JSON object (not an array, not `null`). */
function isObject(value: JsonValue): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolves a validated bind path. Each segment reads an own member of an object, never the
 * prototype chain and never an array index; a missing member or a non-object on the way gives
 * `null`. The result may be an object or an array: conditions see it as such.
 */
export function resolveBinding(path: string, scope: Scope): JsonValue {
  const [root, ...segments] = path.split('.');
  let current: JsonValue = rootOf(root, scope);
  for (const segment of segments) {
    if (!isObject(current) || !Object.hasOwn(current, segment)) return null;
    current = current[segment] ?? null;
  }
  return current;
}

export function evaluate(expression: Expression, scope: Scope): JsonValue {
  if (expression !== null && typeof expression === 'object') {
    return resolveBinding(expression.bind, scope);
  }
  return expression;
}

/** The displayable form of a value: objects and arrays become `null` (they render as nothing). */
export function toScalar(value: JsonValue): Scalar {
  return typeof value === 'object' && value !== null ? null : value;
}

/**
 * Strict JSON equality: same type and value, no coercion. Objects and arrays are never equal to
 * anything, not even themselves.
 */
function strictEqual(left: JsonValue, right: JsonValue): boolean {
  if (typeof left === 'object' && left !== null) return false;
  if (typeof right === 'object' && right !== null) return false;
  return left === right;
}

/** False for `null`, `false`, `0` and `""`; true for everything else, objects and arrays included. */
function truthy(value: JsonValue): boolean {
  return value !== null && value !== false && value !== 0 && value !== '';
}

/** Evaluates a validated condition. `gt`/`lt` are false unless the left side is a number. */
export function test(condition: Condition, scope: Scope): boolean {
  if ('eq' in condition) {
    return strictEqual(evaluate(condition.eq[0], scope), evaluate(condition.eq[1], scope));
  }
  if ('ne' in condition) {
    return !strictEqual(evaluate(condition.ne[0], scope), evaluate(condition.ne[1], scope));
  }
  if ('gt' in condition) {
    const left = evaluate(condition.gt[0], scope);
    return typeof left === 'number' && left > condition.gt[1];
  }
  if ('lt' in condition) {
    const left = evaluate(condition.lt[0], scope);
    return typeof left === 'number' && left < condition.lt[1];
  }
  if ('truthy' in condition) return truthy(evaluate(condition.truthy, scope));
  if ('not' in condition) return !test(condition.not, scope);
  if ('all' in condition) return condition.all.every((item) => test(item, scope));
  return condition.any.some((item) => test(item, scope));
}

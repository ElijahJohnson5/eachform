/**
 * Evaluation of validated expressions and conditions, with the renderer rules of
 * `protocol/README.md` ("UI trees"). The evaluator itself is `@eachform/protocol/values`, the one
 * the host SDK checks submits with (ADR-0037), so the form a person sees and the rules the server
 * applies cannot disagree. Nothing here runs code: a binding is a walk over own members of plain
 * JSON objects, conditions are a fixed set of comparisons and computations a fixed set of exact
 * decimal operations.
 */

import {
  evaluate as evaluateExpression,
  resolveBinding as resolvePath,
  test as testCondition,
} from '@eachform/protocol/values';
import type { EvalValue, RequestDay } from '@eachform/protocol/values';

import type { Condition, Expression, JsonObject, JsonValue } from './protocol.ts';

/**
 * What `{ bind }` paths resolve against: `data.*` (resource outputs and records), `slot.*` (slot
 * context), inside a list item `item.*` (the current element of the list's array), inside a form
 * `form.*` (each shown field's current value, `null` when empty or hidden) and `now.today` (the
 * panel's request day).
 */
export interface Scope {
  readonly data: JsonObject;
  readonly slot: JsonObject;
  /** The current list item; absent outside lists. */
  readonly item?: JsonValue;
  /** The enclosing form's current values by field name; absent outside forms. */
  readonly form?: Readonly<Record<string, unknown>>;
  /** The panel's request day; absent when it has none. */
  readonly now?: RequestDay;
}

/** A value that can be displayed. Objects and arrays display as nothing, like `null`. */
export type Scalar = string | number | boolean | null;

/** Values the evaluator returns came from the scope's JSON or are scalars it computed. */
function isJson(value: EvalValue): value is JsonValue {
  return typeof value !== 'undefined';
}

function toJson(value: EvalValue): JsonValue {
  return isJson(value) ? value : null;
}

/**
 * Resolves a validated bind path. Each segment reads an own member of an object, never the
 * prototype chain and never an array index; a missing member or a non-object on the way gives
 * `null`. The result may be an object or an array: conditions see it as such.
 */
export function resolveBinding(path: string, scope: Scope): JsonValue {
  return toJson(resolvePath(path, scope));
}

/** The value of a validated expression: a literal, a binding or a computation. */
export function evaluate(expression: Expression, scope: Scope): JsonValue {
  return toJson(evaluateExpression(expression, scope));
}

/** The displayable form of a value: objects and arrays become `null` (they render as nothing). */
export function toScalar(value: JsonValue): Scalar {
  return typeof value === 'object' && value !== null ? null : value;
}

/** Evaluates a validated condition. `gt`/`lt` are false unless the left side is a number. */
export function test(condition: Condition, scope: Scope): boolean {
  return testCondition(condition, scope);
}

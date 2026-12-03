/**
 * Evaluation of validated expressions and conditions (draft §3). Nothing here runs code: a
 * binding is a property walk over own properties of plain JSON objects, and conditions are a
 * fixed set of comparisons.
 */

import { isPlainObject } from './validate.ts';
import type { Condition, Expression, JsonObject } from './wire-draft.ts';

/** What `{ bind }` paths resolve against: `data.*` (resource outputs) and `slot.*` (slot context). */
export interface Scope {
  readonly data: JsonObject;
  readonly slot: JsonObject;
}

/** The only values an expression can produce. Objects and arrays never reach the renderer. */
export type Scalar = string | number | boolean | null;

function isScalar(value: unknown): value is Scalar {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

/**
 * Resolves a validated bind path. Missing segments, arrays, non-plain objects and non-scalar
 * results all resolve to `null`, so a binding can never hand an object or a function to React.
 */
export function resolveBinding(path: string, scope: Scope): Scalar {
  const [root, ...segments] = path.split('.');
  let current: unknown = root === 'data' ? scope.data : root === 'slot' ? scope.slot : undefined;
  for (const segment of segments) {
    if (!isPlainObject(current) || !Object.hasOwn(current, segment)) return null;
    current = current[segment];
  }
  return isScalar(current) ? current : null;
}

export function evaluate(expression: Expression, scope: Scope): Scalar {
  if (expression !== null && typeof expression === 'object') {
    return resolveBinding(expression.bind, scope);
  }
  return expression;
}

/** `null`, `false`, `0` and `""` are falsy; every other scalar is truthy. */
function truthy(value: Scalar): boolean {
  return value !== null && value !== false && value !== 0 && value !== '';
}

/** Evaluates a validated condition. `gt`/`lt` are false unless the left side is a number. */
export function test(condition: Condition, scope: Scope): boolean {
  if ('eq' in condition) {
    return evaluate(condition.eq[0], scope) === evaluate(condition.eq[1], scope);
  }
  if ('ne' in condition) {
    return evaluate(condition.ne[0], scope) !== evaluate(condition.ne[1], scope);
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

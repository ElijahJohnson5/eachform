/**
 * The one evaluator of UI tree expressions and conditions (protocol/README.md, "UI trees";
 * ADR-0037), shared by the React renderer, the live preview and the host SDK's submit checks so
 * they cannot disagree. Nothing here runs code: a binding is a walk over own members of plain
 * JSON objects, conditions are a fixed set of comparisons and computations a fixed set of exact
 * decimal operations. No clock: "today" is whatever the caller's scope carries (`now`).
 */

import {
  add,
  multiply,
  roundHalfAwayFromZero,
  subtract,
  toDecimal,
  toNumber,
} from './exact-decimal.ts';
import type { Decimal } from './exact-decimal.ts';
import { isCalendarDate, isUtcInstant } from './field-values-dates.ts';
import type { Computation, Condition, Expression } from './generated/types.ts';

/**
 * A value as the evaluator sees it: a scalar, or an object or array (which display as nothing and
 * are never equal to anything).
 */
export type EvalValue = string | number | boolean | null | object;
/** A JSON object of values by member name. */
export type EvalObject = Readonly<Record<string, unknown>>;

/** The request's day (a panel's `now`, ADR-0037). */
export interface RequestDay {
  /** `YYYY-MM-DD`. */
  readonly today: string;
  /** IANA time zone the day is in; instants count as their day there. */
  readonly timeZone: string;
}

/**
 * What bindings resolve against: `data.*` (resolved resource outputs and records), `slot.*` (the
 * validated slot or route context), `item.*` inside a list item, `form.*` inside a form (each
 * field's current value, `null` when empty or hidden) and `now.today`.
 */
export interface EvalScope {
  readonly data: EvalObject;
  readonly slot: EvalObject;
  /** The current list element; absent outside lists. */
  readonly item?: unknown;
  /** The enclosing form's field values by name; absent outside forms. */
  readonly form?: EvalObject;
  /** The request's day; absent when the panel has none (then `now.today` is `null`). */
  readonly now?: RequestDay;
}

function isObject(value: unknown): value is EvalObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A value read from data: `undefined` and anything that is not JSON-like is `null`. */
function valueOf(value: unknown): EvalValue {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  return typeof value === 'object' && value !== null ? value : null;
}

function rootOf(name: string | undefined, scope: EvalScope): unknown {
  switch (name) {
    case 'data':
      return scope.data;
    case 'slot':
      return scope.slot;
    case 'item':
      return scope.item ?? null;
    case 'form':
      return scope.form ?? null;
    case 'now':
      return scope.now === undefined ? null : { today: scope.now.today };
    default:
      return null;
  }
}

/**
 * Resolves a validated bind path. Each segment reads an own member of an object, never the
 * prototype chain and never an array index; a missing member or a non-object on the way gives
 * `null`. The result may be an object or an array: conditions see it as such.
 */
export function resolveBinding(path: string, scope: EvalScope): EvalValue {
  const [root, ...segments] = path.split('.');
  let current: unknown = rootOf(root, scope);
  for (const segment of segments) {
    if (!isObject(current) || !Object.hasOwn(current, segment)) return null;
    current = current[segment];
  }
  return valueOf(current);
}

// --- Computations --------------------------------------------------------------------------------

/** Days since 0000-03-01 of a proleptic Gregorian date (Hinnant's days_from_civil). */
function dayNumber(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe;
}

/** The calendar day of an instant in `timeZone` (UTC when the zone is unknown). */
function instantDay(instant: string, timeZone: string | undefined): string {
  if (timeZone !== undefined && timeZone !== 'UTC') {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date(instant));
      const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
      const day = `${part('year').padStart(4, '0')}-${part('month')}-${part('day')}`;
      if (isCalendarDate(day)) return day;
    } catch {
      // An unknown zone: fall back to UTC.
    }
  }
  return instant.slice(0, 10);
}

/** The day number of a date or instant value, or `null`. */
function dayOf(value: EvalValue, scope: EvalScope): number | null {
  let text: string;
  if (isCalendarDate(value)) text = value;
  else if (isUtcInstant(value)) text = instantDay(value, scope.now?.timeZone);
  else return null;
  const [year = 0, month = 0, day = 0] = text.split('-').map(Number);
  return dayNumber(year, month, day);
}

function decimalOf(expression: Expression, scope: EvalScope): Decimal | null {
  const value = evaluate(expression, scope);
  return typeof value === 'number' ? toDecimal(value) : null;
}

function compute(computation: Computation, scope: EvalScope): number | null {
  if ('days' in computation) {
    const from = dayOf(evaluate(computation.days[0], scope), scope);
    const to = dayOf(evaluate(computation.days[1], scope), scope);
    return from === null || to === null ? null : to - from;
  }
  if ('round' in computation) {
    const value = decimalOf(computation.round, scope);
    return value === null ? null : toNumber(roundHalfAwayFromZero(value));
  }
  const operands =
    'add' in computation
      ? computation.add
      : 'sub' in computation
        ? computation.sub
        : computation.mul;
  const values: Decimal[] = [];
  for (const operand of operands) {
    const value = decimalOf(operand, scope);
    if (value === null) return null;
    values.push(value);
  }
  const [first, ...rest] = values;
  if (first === undefined) return null;
  const op = 'add' in computation ? add : 'sub' in computation ? subtract : multiply;
  return toNumber(rest.reduce(op, first));
}

/** The value of a validated expression: a literal, a binding or a computation. */
export function evaluate(expression: Expression, scope: EvalScope): EvalValue {
  if (expression === null || typeof expression !== 'object') return expression;
  if ('bind' in expression) return resolveBinding(expression.bind, scope);
  return compute(expression, scope);
}

// --- Conditions ----------------------------------------------------------------------------------

/**
 * Strict JSON equality: same type and value, no coercion. Objects and arrays are never equal to
 * anything, not even themselves.
 */
function strictEqual(left: EvalValue, right: EvalValue): boolean {
  if (typeof left === 'object' && left !== null) return false;
  if (typeof right === 'object' && right !== null) return false;
  return left === right;
}

/** False for `null`, `false`, `0` and `""`; true for everything else, objects and arrays included. */
function truthy(value: EvalValue): boolean {
  return value !== null && value !== false && value !== 0 && value !== '';
}

/** Evaluates a validated condition. `gt`/`lt` are false unless the left side is a number. */
export function test(condition: Condition, scope: EvalScope): boolean {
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

/** Whether a field value counts as filled in for `requiredWhen` (ADR-0037). */
export function isFilled(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '' && value !== false;
}

/**
 * The generic guard rule evaluator (ADR-0022): one reviewed guard whose behavior is data. A
 * feature plan's `guards` section is lowered by `eachform plan build` into {@link GuardRules} and
 * embedded, as a literal, in a generated guard source:
 *
 * ```ts
 * import { defineRuleGuard } from '@eachform/guest';
 * export const guard = defineRuleGuard({ protocol: 1, hook: 'job.beforeComplete', plan: 'sha256:…', rules: [...] });
 * ```
 *
 * The build worker compiles that source exactly like a hand-written guard (same container, same
 * Wasm recipe), so the module digest covers this evaluator and the rule data together. Nothing
 * here interprets code: the data selects among a fixed set of deterministic predicates.
 *
 * Semantics (the plan schema's `guard`, `guardRule` and `condition`):
 *
 * - Rules run in order. A rule applies when its `when` holds (or it has none); an applying rule
 *   whose `require` does not hold denies with its `deny`. The first denial wins; no denial allows.
 *   A guard can only deny: the host still decides who may complete a job at all.
 * - A pointer (`/job/valueCents`) walks own object members of the input; anything else
 *   (a missing member, an array or a scalar on the way) is "missing".
 * - `field` + `equals`: strict equality with a string, integer or boolean. `atLeast`, `atMost`,
 *   `greaterThan`, `lessThan`: the field is a finite number and compares so. `count`: the field is
 *   an array and its length compares so. `present`: the field is neither missing nor `null`.
 *   A missing field or one of another type never satisfies a comparison.
 * - `{count:<pointer>}` in a deny message becomes the length of that input array (0 if it is not
 *   an array).
 * - Malformed rule data throws. At build time (Wizer runs `defineRuleGuard`) that fails the build;
 *   at run time the guest traps and the host treats the guard as unavailable (fail closed).
 *
 * Guest-side code: ES2020, no clock, randomness, I/O or protocol runtime code (type-only imports).
 */
import type { PlanGuardRule } from '@eachform/protocol';

import { defineGuard, type GuardDefinition, type GuardResult } from './guard.ts';

/** The rule data of one plan-built guard (canonical JSON in the generated source). */
export interface GuardRules {
  readonly protocol: 1;
  /** The hook the rules are for, e.g. `job.beforeComplete`. */
  readonly hook: string;
  /** Digest of the feature plan the rules were lowered from: provenance, never evaluated. */
  readonly plan: string;
  readonly rules: readonly PlanGuardRule[];
}

/** Deepest condition nesting the evaluator accepts (the plan checker allows 4). */
export const MAX_CONDITION_DEPTH = 8;
/** Most rules per guard (the plan schema's limit). */
export const MAX_RULES = 8;

const COMPARATORS = ['equals', 'atLeast', 'atMost', 'greaterThan', 'lessThan'] as const;
type Comparator = (typeof COMPARATORS)[number];

const PLACEHOLDER = /\{count:((?:\/[A-Za-z][A-Za-z0-9_]*)+)\}/g;

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/** The input member at `pointer`, or `undefined` when missing. */
export function lookup(input: unknown, pointer: string): unknown {
  if (!pointer.startsWith('/')) throw new TypeError(`invalid input pointer ${pointer}`);
  let current: unknown = input;
  for (const segment of pointer.slice(1).split('/')) {
    if (!isObject(current) || !own(current, segment)) return undefined;
    current = Reflect.get(current, segment);
  }
  return current;
}

/** The one comparator a field or count condition has. */
function comparatorOf(condition: object): Comparator {
  const found = COMPARATORS.filter((name) => own(condition, name));
  const [only] = found;
  if (found.length !== 1 || only === undefined) {
    throw new TypeError('a field or count condition needs exactly one comparator');
  }
  return only;
}

function compareNumber(actual: number, comparator: Comparator, bound: unknown): boolean {
  if (typeof bound !== 'number') throw new TypeError(`${comparator} needs a number`);
  switch (comparator) {
    case 'equals':
      return actual === bound;
    case 'atLeast':
      return actual >= bound;
    case 'atMost':
      return actual <= bound;
    case 'greaterThan':
      return actual > bound;
    default:
      return actual < bound;
  }
}

function pointerOf(condition: object, member: string): string {
  const pointer: unknown = Reflect.get(condition, member);
  if (typeof pointer !== 'string') throw new TypeError(`${member} needs an input pointer`);
  return pointer;
}

/** `field` with one comparator (`PlanFieldCondition`). */
function fieldHolds(condition: object, input: unknown): boolean {
  const comparator = comparatorOf(condition);
  const actual = lookup(input, pointerOf(condition, 'field'));
  const bound: unknown = Reflect.get(condition, comparator);
  if (comparator === 'equals') {
    if (typeof bound !== 'string' && typeof bound !== 'number' && typeof bound !== 'boolean') {
      throw new TypeError('equals needs a string, number or boolean');
    }
    return actual === bound;
  }
  return (
    typeof actual === 'number' &&
    Number.isFinite(actual) &&
    compareNumber(actual, comparator, bound)
  );
}

/** `count` with one comparator (`PlanCountCondition`). */
function countHolds(condition: object, input: unknown): boolean {
  const comparator = comparatorOf(condition);
  const actual = lookup(input, pointerOf(condition, 'count'));
  return (
    Array.isArray(actual) &&
    compareNumber(actual.length, comparator, Reflect.get(condition, comparator))
  );
}

function conditions(condition: object, member: string): readonly unknown[] {
  const value: unknown = Reflect.get(condition, member);
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(`${member} needs at least one condition`);
  }
  return value;
}

/**
 * Whether `condition` (a `PlanCondition`) holds for `input`. Throws on a malformed condition
 * rather than guessing.
 */
export function holds(condition: unknown, input: unknown, depth = 1): boolean {
  if (depth > MAX_CONDITION_DEPTH) throw new TypeError('conditions are nested too deeply');
  if (!isObject(condition)) throw new TypeError('a condition is an object');
  const nested = (value: unknown): boolean => holds(value, input, depth + 1);
  if (own(condition, 'all')) return conditions(condition, 'all').every(nested);
  if (own(condition, 'any')) return conditions(condition, 'any').some(nested);
  if (own(condition, 'present')) {
    const actual = lookup(input, pointerOf(condition, 'present'));
    return actual !== undefined && actual !== null;
  }
  if (own(condition, 'count')) return countHolds(condition, input);
  if (own(condition, 'field')) return fieldHolds(condition, input);
  throw new TypeError('unknown condition');
}

/** A deny message with its `{count:<pointer>}` placeholders filled in. */
export function denyMessage(message: string, input: unknown): string {
  return message.replace(PLACEHOLDER, (_match, pointer: string) => {
    const value = lookup(input, pointer);
    return String(Array.isArray(value) ? value.length : 0);
  });
}

/** The rule data's shape (the rules array, each rule's `require` and `deny`). */
function checkRules(data: unknown): void {
  if (!isObject(data) || Reflect.get(data, 'protocol') !== 1) {
    throw new TypeError('rule data protocol must be 1');
  }
  const rules: unknown = Reflect.get(data, 'rules');
  if (!Array.isArray(rules) || rules.length === 0 || rules.length > MAX_RULES) {
    throw new TypeError(`rule data needs 1 to ${MAX_RULES} rules`);
  }
  for (const rule of rules) {
    const deny: unknown = isObject(rule) ? Reflect.get(rule, 'deny') : undefined;
    if (!isObject(rule) || !isObject(Reflect.get(rule, 'require')) || !isObject(deny)) {
      throw new TypeError('a rule needs require and deny');
    }
    const strings = ['reasonCode', 'message'].every(
      (key) => typeof Reflect.get(deny, key) === 'string',
    );
    if (!strings) throw new TypeError('a deny needs a reason code and a message');
  }
}

/** Runs the rules on a hook input: the first applying rule that is not met denies. */
export function evaluateRules(data: GuardRules, input: unknown): GuardResult {
  for (const rule of data.rules) {
    const applies = rule.when === undefined || holds(rule.when, input);
    if (applies && !holds(rule.require, input)) {
      return {
        allowed: false,
        reasonCode: rule.deny.reasonCode,
        message: denyMessage(rule.deny.message, input),
      };
    }
  }
  return { allowed: true };
}

/**
 * The guard for `data`: what a plan-built guard source exports as `guard`. Checks the data's
 * shape up front (at build time inside Wizer), then evaluates per call.
 */
export function defineRuleGuard(data: GuardRules): GuardDefinition<unknown> {
  checkRules(data);
  return defineGuard((envelope) => evaluateRules(data, envelope.input));
}

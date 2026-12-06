// Tree scope, bindings, expressions and conditions of a UI tree.

import type { Computation } from '@eachform/protocol';

import {
  BIND_PATH_PATTERN,
  COMPUTATION_LIMITS,
  FORM_BIND_PATH_PATTERN,
  ITEM_BIND_PATH_PATTERN,
  LIMITS,
  NOW_BIND_PATH,
  SLOT_BIND_PATH_PATTERN,
} from './protocol.ts';
import type { Aggregate, Condition, Expression, InputValue, Literal } from './protocol.ts';
import {
  Invalid,
  array,
  bounded,
  enumValue,
  isPlainObject,
  keys,
  messageString,
  object,
  unreachable,
} from './validate-primitives.ts';
import type { PlainObject } from './validate-primitives.ts';

/** Per-tree state: declared data keys, record sources, node count, form and button ids. */
export interface TreeScope {
  readonly declared: ReadonlySet<string>;
  /** The tree's record sources' locators, as canonical text, for `saveRecord`. */
  readonly records: ReadonlySet<string>;
  /** The data keys of the tree's record sources, for transition steps. */
  readonly recordKeys: ReadonlySet<string>;
  /** Form and button ids seen (one namespace). */
  readonly triggers: Set<string>;
  /** The measures of the tree's aggregate queries, by data key (`summary` sources). */
  readonly aggregates: ReadonlyMap<string, Aggregate>;
  /** `<source>.<measure>` of every measure a `summary` shows (each at most once). */
  readonly summaries: Set<string>;
  /** The data keys of the tree's list queries (not aggregates): `board` sources. */
  readonly lists: ReadonlySet<string>;
  boards: number;
  nodes: number;
  forms: number;
  buttons: number;
}

/** Where a node sits: inside a list item (`item.*` allowed) and inside which form. */
export interface NodeContext {
  readonly inList: boolean;
  /** Field names of the enclosing form seen so far, or `null` outside forms. */
  readonly form: Set<string> | null;
  /**
   * `form.<field>` reads of the enclosing form's displays and `requiredWhen`s (ADR-0037), which
   * may name any of its fields: checked once the form's children are all seen.
   */
  readonly reads?: Set<string>;
}

/**
 * Which `form.<field>` reads an expression may make (ADR-0037): none (outside forms, link
 * context), only fields before it (a `when` test inside a form) or any field of the form.
 */
export type FormReads = 'none' | 'before' | 'any';

export const TOP_LEVEL: NodeContext = { inList: false, form: null };

export function bindPath(value: PlainObject, path: string, pattern: RegExp): string {
  keys(value, path, ['bind'], []);
  const bind = value['bind'];
  if (typeof bind !== 'string' || bind.length > LIMITS.maxBindLength || !pattern.test(bind)) {
    throw new Invalid('bad_bind', `${path}/bind`, `bind path must match ${pattern.source}`);
  }
  return bind;
}

/** A literal: a `message` string, a finite number, a boolean or `null`. */
export function literal(value: unknown, path: string): Literal {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Invalid('bad_number', path, 'must be a finite number');
    return value;
  }
  if (typeof value === 'string') return messageString(value, path);
  throw new Invalid('bad_type', path, 'must be a literal or a binding');
}

/** A bind path that matches `pattern`, if `value` is one (no error otherwise). */
export function bindMatching(value: PlainObject, pattern: RegExp): string | null {
  const bind = value['bind'];
  return typeof bind === 'string' && bind.length <= LIMITS.maxBindLength && pattern.test(bind)
    ? bind
    : null;
}

/** A `data.*` or `slot.*` binding (schema `binding`) whose data key the tree declares. */
export function binding(value: PlainObject, path: string, scope: TreeScope): { bind: string } {
  if (bindMatching(value, ITEM_BIND_PATH_PATTERN) !== null) {
    throw new Invalid('bad_scope', `${path}/bind`, 'item.* binds are allowed only in list items');
  }
  if (bindMatching(value, FORM_BIND_PATH_PATTERN) !== null) {
    throw new Invalid(
      'bad_scope',
      `${path}/bind`,
      "form.* binds are allowed only in a form's fields",
    );
  }
  const bind = bindPath(value, path, BIND_PATH_PATTERN);
  const [root, key] = bind.split('.');
  if (root === 'data' && (key === undefined || !scope.declared.has(key))) {
    throw new Invalid('undeclared_data', `${path}/bind`, 'binding names an undeclared data key');
  }
  return { bind };
}

/** A `form.<field>` read where `reads` allows it (ADR-0037). */
function formRead(bind: string, path: string, ctx: NodeContext, reads: FormReads): string {
  const field = bind.slice('form.'.length);
  if (ctx.form === null || ctx.reads === undefined || reads === 'none') {
    throw new Invalid('bad_scope', path, "form.* binds are allowed only in a form's fields");
  }
  if (reads === 'any') {
    ctx.reads.add(field);
  } else if (!ctx.form.has(field)) {
    throw new Invalid('bad_scope', path, 'a when test reads only fields before it');
  }
  return bind;
}

/** Operands of a computation operator that takes a list. */
function operandList(
  value: unknown,
  path: string,
  op: string,
  min: number,
  max: number,
): readonly unknown[] {
  const list = array(value, path, op);
  if (list.length < min || list.length > max) {
    throw new Invalid(
      'bad_type',
      path,
      min === max ? `${op} takes ${min} operands` : `${op} takes ${min} to ${max} operands`,
    );
  }
  return list;
}

const COMPUTATION_OPERATORS = ['add', 'sub', 'mul', 'round', 'days'] as const;

/** A computation (ADR-0037): `depth` is its nesting, the outermost being 1. */
function computation(
  value: PlainObject,
  path: string,
  scope: TreeScope,
  ctx: NodeContext,
  reads: FormReads,
  depth: number,
): Computation {
  if (depth > COMPUTATION_LIMITS.maxDepth) {
    throw new Invalid(
      'too_deep',
      path,
      `computations nest at most ${COMPUTATION_LIMITS.maxDepth} deep`,
    );
  }
  const ops = Object.keys(value);
  if (ops.length !== 1) {
    throw new Invalid('bad_type', path, 'a computation has exactly one operator');
  }
  const op = enumValue(ops[0], path, COMPUTATION_OPERATORS);
  const at = `${path}/${op}`;
  const inner = (item: unknown, where: string): Expression =>
    expression(item, where, scope, ctx, reads, depth);
  if (op === 'round') return { round: inner(value[op], at) };
  if (op === 'add') {
    const list = operandList(value[op], at, op, 2, COMPUTATION_LIMITS.maxAddOperands);
    const [first, second, ...rest] = list.map((item, i) => inner(item, `${at}/${i}`));
    if (first === undefined || second === undefined) {
      throw new Invalid('bad_type', at, 'add takes at least 2 operands');
    }
    return { add: [first, second, ...rest] };
  }
  const [a, b] = operandList(value[op], at, op, 2, 2);
  const pair: [Expression, Expression] = [inner(a, `${at}/0`), inner(b, `${at}/1`)];
  switch (op) {
    case 'sub':
      return { sub: pair };
    case 'mul':
      return { mul: pair };
    case 'days':
      return { days: pair };
    default:
      return unreachable(op);
  }
}

/**
 * A literal; a `data.*` / `slot.*` binding whose data key the tree declares; (inside a list item
 * only) an `item.*` binding; `now.today`; (inside a form, as `reads` allows) a `form.<field>`
 * binding; or a computation over these (ADR-0037). `depth` is the enclosing computation's.
 */
export function expression(
  value: unknown,
  path: string,
  scope: TreeScope,
  ctx: NodeContext,
  reads: FormReads = 'any',
  depth = 0,
): Expression {
  if (!isPlainObject(value)) return literal(value, path);
  if (!Object.hasOwn(value, 'bind')) {
    return computation(value, path, scope, ctx, reads, depth + 1);
  }
  keys(value, path, ['bind'], []);
  if (value['bind'] === NOW_BIND_PATH) return { bind: NOW_BIND_PATH };
  const item = bindMatching(value, ITEM_BIND_PATH_PATTERN);
  if (item !== null) {
    if (!ctx.inList) {
      throw new Invalid('bad_scope', `${path}/bind`, 'item.* binds are allowed only in list items');
    }
    return { bind: item };
  }
  const form = bindMatching(value, FORM_BIND_PATH_PATTERN);
  if (form !== null) return { bind: formRead(form, `${path}/bind`, ctx, reads) };
  return binding(value, path, scope);
}

/** A field's optional `requiredWhen` (ADR-0037), which may read any field of its form. */
export function requiredWhen(
  raw: PlainObject,
  path: string,
  scope: TreeScope,
  ctx: NodeContext,
): { readonly requiredWhen?: Condition } {
  if (raw['requiredWhen'] === undefined) return {};
  return { requiredWhen: condition(raw['requiredWhen'], `${path}/requiredWhen`, 1, scope, ctx) };
}

/** A resource input value: a literal or a `slot.*` binding (never `data.*`). */
export function inputValue(value: unknown, path: string): InputValue {
  if (!isPlainObject(value)) return literal(value, path);
  return { bind: bindPath(value, path, SLOT_BIND_PATH_PATTERN) };
}

const CONDITION_OPERATORS = ['eq', 'ne', 'gt', 'lt', 'truthy', 'not', 'all', 'any'] as const;
type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

function pairOf(operand: unknown, at: string, op: ConditionOperator): readonly unknown[] {
  const pair = array(operand, at, op);
  if (pair.length !== 2) throw new Invalid('bad_condition', at, `${op} takes two operands`);
  return pair;
}

export function condition(
  value: unknown,
  path: string,
  depth: number,
  scope: TreeScope,
  ctx: NodeContext,
  reads: FormReads = 'any',
): Condition {
  if (depth > LIMITS.maxConditionDepth) {
    throw new Invalid(
      'condition_too_deep',
      path,
      `conditions nest at most ${LIMITS.maxConditionDepth} deep`,
    );
  }
  const raw = object(value, path, 'condition');
  const ops = Object.keys(raw);
  if (ops.length !== 1) {
    throw new Invalid('bad_condition', path, 'a condition has exactly one operator');
  }
  const op = enumValue<ConditionOperator>(ops[0], path, CONDITION_OPERATORS);
  const at = `${path}/${op}`;
  const operand = raw[op];
  switch (op) {
    case 'eq':
    case 'ne': {
      const pair = pairOf(operand, at, op);
      const operands: [Expression, Expression] = [
        expression(pair[0], `${at}/0`, scope, ctx, reads),
        expression(pair[1], `${at}/1`, scope, ctx, reads),
      ];
      return op === 'eq' ? { eq: operands } : { ne: operands };
    }
    case 'gt':
    case 'lt': {
      const pair = pairOf(operand, at, op);
      const bound = pair[1];
      if (typeof bound !== 'number' || !Number.isFinite(bound)) {
        throw new Invalid('bad_number', `${at}/1`, `${op} compares against a number literal`);
      }
      const operands: [Expression, number] = [
        expression(pair[0], `${at}/0`, scope, ctx, reads),
        bound,
      ];
      return op === 'gt' ? { gt: operands } : { lt: operands };
    }
    case 'truthy':
      return { truthy: expression(operand, at, scope, ctx, reads) };
    case 'not':
      return { not: condition(operand, at, depth + 1, scope, ctx, reads) };
    case 'all':
    case 'any': {
      const list = bounded(operand, at, 'conditions', LIMITS.maxConditions);
      const [first, ...rest] = list.map((item, index) =>
        condition(item, `${at}/${index}`, depth + 1, scope, ctx, reads),
      );
      if (first === undefined) throw new Invalid('bad_condition', at, `${op} needs a condition`);
      const conditions: [Condition, ...Condition[]] = [first, ...rest];
      return op === 'all' ? { all: conditions } : { any: conditions };
    }
    default:
      return unreachable(op);
  }
}

/**
 * The plan checker's computed values and conditions (ADR-0037):
 *
 * - `plan.compute.unsupported` / `plan.condition.unsupported`: the catalog's
 *   `storage.expressions` does not list `computed` / `conditions` (an older host SDK that would
 *   not evaluate them; fail closed).
 * - `plan.compute.view` / `plan.condition.view`: used where they do not apply (a resource view; a
 *   `requiredWhen` outside a form).
 * - `plan.compute.field` / `plan.condition.field`: an operand or condition names no field of the
 *   record (in a form: no control of the form).
 * - `plan.compute.type`: the operands do not fit the operation (money in two currencies, money
 *   times money, days between things that are not dates).
 * - `plan.compute.depth` / `plan.condition.depth`: nested deeper than 3 / 2.
 * - `plan.condition.self`, `plan.condition.order`: a condition reads its own field, or a
 *   `visibleWhen` in a form reads a control below it (which would let fields hide each other).
 * - `plan.condition.value`, `plan.condition.operator`: a compared value the field cannot hold, a
 *   comparison its type does not have.
 * - `plan.condition.required`: `requiredWhen` on a field the record schema always requires.
 */

import type {
  CollectionView,
  PlanComputation,
  PlanComputeOperand,
  PlanRecordCondition,
} from '@eachform/protocol';
import { isCalendarDate } from '@eachform/protocol/values';

import { isComputedValue } from './binding.ts';
import type { CollectionViewScope } from './check-collection-fields.ts';
import type { CheckContext } from './check-support.ts';
import { list } from './check-support.ts';
import { literalProblem } from './schema-types.ts';

/** Deepest nesting of computation operands (a computation is depth 1). */
export const MAX_COMPUTE_DEPTH = 3;
/** Deepest nesting of `all`/`any` in a record condition. */
export const MAX_CONDITION_GROUPS = 2;

type Property = CollectionViewScope['collection']['record']['properties'][string];

/** What a value is, for computations and comparisons. */
export type ValueType =
  | { readonly t: 'number' }
  | { readonly t: 'money'; readonly currency: string }
  | { readonly t: 'date' }
  | { readonly t: 'instant' }
  | { readonly t: 'other' };

/** The value type of a record property. */
export function propertyType(property: Property | undefined): ValueType {
  if (property === undefined) return { t: 'other' };
  if (property.type === 'integer' && 'kind' in property && property.kind === 'money') {
    return { t: 'money', currency: property.currency ?? '' };
  }
  if (property.type === 'integer' || property.type === 'number') return { t: 'number' };
  if (property.type === 'string' && 'kind' in property) {
    if (property.kind === 'date') return { t: 'date' };
    if (property.kind === 'dateTime') return { t: 'instant' };
  }
  return { t: 'other' };
}

const describe = (type: ValueType): string =>
  type.t === 'money'
    ? `an amount in ${type.currency}`
    : type.t === 'number'
      ? 'a number'
      : type.t === 'date'
        ? 'a date'
        : type.t === 'instant'
          ? 'a date and time'
          : 'not a number or a date';

/** Which fields a view's expressions may read, and how. */
interface Reads {
  readonly scope: CollectionViewScope;
  /** In a form: its controls in order (by record field). */
  readonly controls: readonly string[] | undefined;
}

function readsOf(scope: CollectionViewScope): Reads {
  const editing = scope.view.kind === 'edit' || scope.view.kind === 'create';
  const controls = editing
    ? scope.view.fields.flatMap((field) => ('field' in field ? [field.field] : []))
    : undefined;
  return { scope, controls };
}

/** The field `name` as an operand or compared field: its property, or undefined (reported). */
function readField(
  reads: Reads,
  name: string,
  at: string,
  code: 'plan.compute.field' | 'plan.condition.field',
): Property | undefined {
  const { ctx, view, collection } = reads.scope;
  const property = collection.record.properties[name];
  const inForm = reads.controls !== undefined;
  if (property === undefined || (inForm && !reads.controls.includes(name))) {
    ctx.report(
      code,
      at,
      property === undefined
        ? `collection \`${view.collection}\` has no field \`${name}\``
        : `\`${name}\` is not a field of this form, so its value is not known while the form is filled in`,
      inForm
        ? `Use one of the form's fields: ${list([...reads.controls])}, or add \`${name}\` to the form.`
        : `Use one of the record's fields: ${list(Object.keys(collection.record.properties).toSorted())}.`,
    );
    return undefined;
  }
  return property;
}

/** The type of a computation, or undefined when it does not check (reported). */
function computeType(
  reads: Reads,
  computation: PlanComputation,
  at: string,
  depth: number,
): ValueType | undefined {
  const { ctx } = reads.scope;
  if (depth > MAX_COMPUTE_DEPTH) {
    ctx.report(
      'plan.compute.depth',
      at,
      `computations nest at most ${MAX_COMPUTE_DEPTH} deep`,
      'Split the calculation, or simplify it.',
    );
    return undefined;
  }
  const [op, operands] = Object.entries(computation)[0] ?? ['', []];
  const types = (operands as readonly PlanComputeOperand[]).map((operand, index) =>
    operandType(reads, operand, `${at}/${op}/${index}`, depth),
  );
  if (types.some((type) => type === undefined)) return undefined;
  const known = types.filter((type): type is ValueType => type !== undefined);
  const mismatch = (message: string, hint: string): undefined => {
    ctx.report('plan.compute.type', `${at}/${op}`, message, hint);
    return undefined;
  };
  if (op === 'daysBetween') {
    if (known.every((type) => type.t === 'date' || type.t === 'instant')) return { t: 'number' };
    return mismatch(
      `days between needs two dates, not ${known.map(describe).join(' and ')}`,
      'Count the days between date fields, the record’s creation or update time, or today.',
    );
  }
  const money = known.filter((type) => type.t === 'money');
  const numbers = known.filter((type) => type.t === 'number');
  if (money.length + numbers.length !== known.length) {
    return mismatch(
      `${op} needs numbers or amounts, not ${known.map(describe).join(' and ')}`,
      'Use number or amount fields; count days between dates with daysBetween.',
    );
  }
  if (op === 'multiply') {
    if (money.length === 2) {
      return mismatch(
        'an amount times an amount is not an amount',
        'Multiply an amount by a number (a quantity, hours, a rate).',
      );
    }
    return money[0] ?? { t: 'number' };
  }
  // add, subtract
  if (money.length === 0) return { t: 'number' };
  const currencies = new Set(money.map((type) => (type.t === 'money' ? type.currency : '')));
  if (numbers.length > 0 || currencies.size > 1) {
    return mismatch(
      currencies.size > 1
        ? `amounts in ${list([...currencies])} cannot be added up`
        : 'an amount and a plain number cannot be added up',
      'Add or subtract amounts in one currency (multiply a number by an amount to get one).',
    );
  }
  return money[0];
}

function operandType(
  reads: Reads,
  operand: PlanComputeOperand,
  at: string,
  depth: number,
): ValueType | undefined {
  if ('field' in operand) {
    const property = readField(reads, operand.field, `${at}/field`, 'plan.compute.field');
    return property === undefined ? undefined : propertyType(property);
  }
  if ('record' in operand) {
    if (reads.scope.view.kind === 'create') {
      reads.scope.ctx.report(
        'plan.compute.field',
        `${at}/record`,
        'a create form has no record yet, so it has no creation or update time',
        'Use the form’s fields or today.',
      );
      return undefined;
    }
    return { t: 'instant' };
  }
  if ('const' in operand) return { t: 'number' };
  if ('today' in operand) return { t: 'date' };
  return computeType(reads, operand, at, depth + 1);
}

/** The result type of a checked computed value (for lowering its format). */
export function computedType(
  scope: CollectionViewScope,
  computation: PlanComputation,
  at: string,
): ValueType | undefined {
  return computeType(readsOf(scope), computation, at, 1);
}

function comparatorOf(leaf: Extract<PlanRecordCondition, { field: string }>): string {
  return Object.keys(leaf).find((key) => key !== 'field') ?? '';
}

/** One record condition, at `at`, of the field at `own` (or a computed value: undefined). */
function checkCondition(
  reads: Reads,
  condition: PlanRecordCondition,
  at: string,
  own: { readonly field: string | undefined; readonly before: boolean },
  groups: number,
): void {
  const { ctx } = reads.scope;
  if ('all' in condition || 'any' in condition) {
    const group = 'all' in condition ? 'all' : 'any';
    if (groups >= MAX_CONDITION_GROUPS) {
      ctx.report(
        'plan.condition.depth',
        `${at}/${group}`,
        `“all” and “any” nest at most ${MAX_CONDITION_GROUPS} deep`,
        'Simplify the condition.',
      );
      return;
    }
    const items = 'all' in condition ? condition.all : condition.any;
    for (const [index, item] of items.entries()) {
      checkCondition(reads, item, `${at}/${group}/${index}`, own, groups + 1);
    }
    return;
  }
  const name = condition.field;
  if (name === own.field) {
    ctx.report(
      'plan.condition.self',
      `${at}/field`,
      `a condition on \`${name}\` cannot depend on \`${name}\` itself`,
      'Make it depend on another field.',
    );
    return;
  }
  const property = readField(reads, name, `${at}/field`, 'plan.condition.field');
  if (property === undefined) return;
  if (own.before && reads.controls !== undefined) {
    const position = reads.controls.indexOf(name);
    const mine = own.field === undefined ? -1 : reads.controls.indexOf(own.field);
    if (mine >= 0 && position > mine) {
      ctx.report(
        'plan.condition.order',
        `${at}/field`,
        `\`${own.field ?? ''}\` would show depending on \`${name}\`, which comes after it in the form`,
        `Move \`${name}\` above \`${own.field ?? ''}\`, so the form reads top to bottom.`,
      );
    }
  }
  const comparator = comparatorOf(condition);
  const type = propertyType(property);
  const value: unknown = Reflect.get(condition, comparator);
  if (comparator === 'equals' || comparator === 'notEquals' || comparator === 'oneOf') {
    const values = comparator === 'oneOf' && Array.isArray(value) ? value : [value];
    for (const [index, item] of values.entries()) {
      const problem = literalProblem(item, property);
      if (problem !== undefined) {
        ctx.report(
          'plan.condition.value',
          `${at}/${comparator}${comparator === 'oneOf' ? `/${index}` : ''}`,
          `\`${name}\` can never be ${JSON.stringify(item)}: ${problem}`,
          'Compare it with a value the field can hold.',
        );
      }
    }
  } else if (comparator === 'greaterThan' || comparator === 'lessThan') {
    if (type.t !== 'number' && type.t !== 'money') {
      ctx.report(
        'plan.condition.operator',
        `${at}/${comparator}`,
        `\`${name}\` is ${describe(type)}, so it is never more or less than a number`,
        type.t === 'date' || type.t === 'instant'
          ? 'Use before or after for dates.'
          : 'Use equals, one of, or is set.',
      );
    }
  } else if (comparator === 'before' || comparator === 'after') {
    if (type.t !== 'date' && type.t !== 'instant') {
      ctx.report(
        'plan.condition.operator',
        `${at}/${comparator}`,
        `\`${name}\` is ${describe(type)}, so it is never before or after a day`,
        'Use before or after only on date fields.',
      );
    } else if (value !== 'today' && !isCalendarDate(value)) {
      ctx.report(
        'plan.condition.value',
        `${at}/${comparator}`,
        `${JSON.stringify(value)} is not a calendar day`,
        'Compare with "today" or a real date (YYYY-MM-DD).',
      );
    }
  }
}

/** Whether the catalog says the host SDK evaluates `feature` (ADR-0037). */
function gate(
  ctx: CheckContext,
  feature: 'computed' | 'conditions',
  at: string,
  reported: Set<string>,
): void {
  if (ctx.storage?.expressions?.includes(feature) === true || reported.has(feature)) return;
  reported.add(feature);
  ctx.report(
    feature === 'computed' ? 'plan.compute.unsupported' : 'plan.condition.unsupported',
    at,
    feature === 'computed'
      ? 'this host does not compute values in pages'
      : 'this host does not show or require fields depending on other fields',
    'Remove it, or update the host SDK and export its catalog again.',
  );
}

type Field = CollectionView['fields'][number];

/**
 * The computed values and conditions of a list, detail, edit or create view over one of the
 * plan's collections (after the fields themselves were checked).
 */
export function checkViewExpressions(scope: CollectionViewScope): void {
  const { ctx, view, vat, collection } = scope;
  const reads = readsOf(scope);
  const editing = reads.controls !== undefined;
  const reported = new Set<string>();
  for (const [index, field] of view.fields.entries()) {
    const at = `${vat}/fields/${index}`;
    if ('input' in field) continue;
    const display = 'value' in field ? field : undefined;
    if (display !== undefined && isComputedValue(display.value)) {
      gate(ctx, 'computed', `${at}/value`, reported);
      computedType(scope, display.value.compute, `${at}/value/compute`);
    }
    const own = 'field' in field ? field.field : undefined;
    if (field.visibleWhen !== undefined) {
      gate(ctx, 'conditions', `${at}/visibleWhen`, reported);
      checkCondition(
        reads,
        field.visibleWhen,
        `${at}/visibleWhen`,
        { field: own, before: true },
        0,
      );
    }
    const required = 'requiredWhen' in field ? field.requiredWhen : undefined;
    if (required === undefined) continue;
    gate(ctx, 'conditions', `${at}/requiredWhen`, reported);
    if (!editing || own === undefined) {
      ctx.report(
        'plan.condition.view',
        `${at}/requiredWhen`,
        'only a form field can be required',
        'Remove requiredWhen, or put it on a field of an edit or create form.',
      );
      continue;
    }
    if ((collection.record.required ?? []).includes(own)) {
      ctx.report(
        'plan.condition.required',
        `${at}/requiredWhen`,
        `\`${own}\` is always required, so a condition cannot make it required`,
        `Remove requiredWhen, or make \`${own}\` optional first.`,
      );
      continue;
    }
    checkCondition(reads, required, `${at}/requiredWhen`, { field: own, before: false }, 0);
  }
}

/** A resource view's fields: computed values and conditions are for the plan's collections. */
export function checkResourceExpressions(
  ctx: CheckContext,
  fields: readonly Field[],
  vat: string,
): void {
  for (const [index, field] of fields.entries()) {
    const at = `${vat}/fields/${index}`;
    if ('value' in field && isComputedValue(field.value)) {
      ctx.report(
        'plan.compute.view',
        `${at}/value`,
        'values are computed only over the plan’s own records',
        'Show a field of the resource, or compute the value in a view over one of the plan’s collections.',
      );
    }
    if ('visibleWhen' in field && field.visibleWhen !== undefined) {
      ctx.report(
        'plan.condition.view',
        `${at}/visibleWhen`,
        'values are shown depending on fields only over the plan’s own records',
        'Remove visibleWhen.',
      );
    }
  }
}

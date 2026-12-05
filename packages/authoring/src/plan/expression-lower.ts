/**
 * Lowering of computed values and conditions (ADR-0037) into UI tree computations, conditions,
 * `when` nodes and `requiredWhen`. Only entries that use them change: a plan without them lowers
 * to exactly the bytes it lowered to before.
 *
 * - A computed value becomes a computation over the record's fields (`item.body.<f>` in a list,
 *   `data.<key>.body.<f>` in a detail, `form.<f>` in a form) and `now.today`; money times a
 *   number is rounded to whole minor units (`round(mul(…))`, halves away from zero), and a money
 *   result gets a money `format`.
 * - A condition: `equals`/`notEquals` → `eq`/`ne`, `oneOf` → `eq` or `any` of `eq`, `isSet` →
 *   not `null` and not empty text (or either), `greaterThan`/`lessThan` → `gt`/`lt`, `before T` →
 *   `days(field, T) > 0`, `after T` → `days(field, T) < 0` (T `now.today` for `today`).
 * - In a form: a control with `visibleWhen` sits in a `when`, `requiredWhen` is the control's own,
 *   and computed (or conditional) values are key-value rows in field order.
 */

import type {
  CollectionView,
  DisplayField,
  EditField,
  PlanCollection,
  PlanComputation,
  PlanComputeOperand,
  PlanRecordCondition,
} from '@eachform/protocol';

import { isComputedValue } from './binding.ts';
import { propertyType } from './check-expressions.ts';
import type { ValueType } from './check-expressions.ts';

type Properties = PlanCollection['record']['properties'];
type Field = CollectionView['fields'][number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** How a lowered expression reads a record field or system field. */
export interface FieldBinder {
  /** A top-level record field (or a form control). */
  readonly field: (name: string) => unknown;
  /** `createdAt` / `updatedAt` of the shown record. */
  readonly record: (name: 'createdAt' | 'updatedAt') => unknown;
}

const TODAY = { bind: 'now.today' };

/** Reads fields under `prefix` (`item`, `data.<key>`): record bodies when `record`. */
export function binderAt(prefix: string, record: boolean): FieldBinder {
  return {
    field: (name) => ({ bind: `${prefix}${record ? '.body' : ''}.${name}` }),
    record: (name) => ({ bind: `${prefix}.${name}` }),
  };
}

/** Reads a form's controls (`form.<f>`) and the system fields of the record at `data.<key>`. */
export function formBinder(key: string): FieldBinder {
  return {
    field: (name) => ({ bind: `form.${name}` }),
    record: (name) => ({ bind: `data.${key}.${name}` }),
  };
}

interface Lowered {
  readonly expression: unknown;
  readonly type: ValueType;
}

function lowerOperand(
  operand: PlanComputeOperand,
  bind: FieldBinder,
  properties: Properties,
): Lowered {
  if ('field' in operand) {
    return { expression: bind.field(operand.field), type: propertyType(properties[operand.field]) };
  }
  if ('record' in operand)
    return { expression: bind.record(operand.record), type: { t: 'instant' } };
  if ('const' in operand) return { expression: operand.const, type: { t: 'number' } };
  if ('today' in operand) return { expression: TODAY, type: { t: 'date' } };
  return lowerComputation(operand, bind, properties);
}

/** A checked computation as a UI tree computation, with its result type. */
export function lowerComputation(
  computation: PlanComputation,
  bind: FieldBinder,
  properties: Properties,
): Lowered {
  if ('daysBetween' in computation) {
    const [from, to] = computation.daysBetween.map((op) => lowerOperand(op, bind, properties));
    return { expression: { days: [from?.expression, to?.expression] }, type: { t: 'number' } };
  }
  const operands =
    'add' in computation
      ? computation.add
      : 'subtract' in computation
        ? computation.subtract
        : computation.multiply;
  const lowered = operands.map((op) => lowerOperand(op, bind, properties));
  const money = lowered.find((item) => item.type.t === 'money')?.type;
  const type: ValueType = money ?? { t: 'number' };
  const expressions = lowered.map((item) => item.expression);
  if ('add' in computation) return { expression: { add: expressions }, type };
  if ('subtract' in computation) return { expression: { sub: expressions }, type };
  const product = { mul: expressions };
  // Money times a number stays whole minor units (ADR-0037).
  return { expression: money === undefined ? product : { round: product }, type };
}

/** The `format` of a computed value of `type`, if it needs one. */
export function computedFormat(type: ValueType): unknown {
  return type.t === 'money' ? { kind: 'money', currency: type.currency } : undefined;
}

function day(value: string): unknown {
  return value === 'today' ? TODAY : value;
}

/** A checked record condition as a UI tree condition. */
export function lowerCondition(
  condition: PlanRecordCondition,
  field: (name: string) => unknown,
): unknown {
  if ('all' in condition) return { all: condition.all.map((item) => lowerCondition(item, field)) };
  if ('any' in condition) return { any: condition.any.map((item) => lowerCondition(item, field)) };
  const value = field(condition.field);
  if (condition.equals !== undefined) return { eq: [value, condition.equals] };
  if (condition.notEquals !== undefined) return { ne: [value, condition.notEquals] };
  if (condition.oneOf !== undefined) {
    const each = condition.oneOf.map((item) => ({ eq: [value, item] }));
    return each.length === 1 ? each[0] : { any: each };
  }
  if (condition.isSet !== undefined) {
    return condition.isSet
      ? { all: [{ ne: [value, null] }, { ne: [value, ''] }] }
      : { any: [{ eq: [value, null] }, { eq: [value, ''] }] };
  }
  if (condition.greaterThan !== undefined) return { gt: [value, condition.greaterThan] };
  if (condition.lessThan !== undefined) return { lt: [value, condition.lessThan] };
  if (condition.before !== undefined) return { gt: [{ days: [value, day(condition.before)] }, 0] };
  return { lt: [{ days: [value, day(condition.after ?? 'today')] }, 0] };
}

/** Whether a form view needs anything of this module (else it lowers exactly as before). */
export function formUsesExpressions(fields: readonly Field[]): boolean {
  return fields.some(
    (field) =>
      ('visibleWhen' in field && field.visibleWhen !== undefined) ||
      ('requiredWhen' in field && field.requiredWhen !== undefined) ||
      ('value' in field && isComputedValue(field.value)),
  );
}

/**
 * A form's children in field order: each edit field's control (from `control`), its
 * `requiredWhen` and its `when`, and computed values as key-value rows (consecutive ones in one
 * `keyValue`). `bind` reads the form's controls (`form.<f>`) and the edited record's system fields.
 */
export function formChildren(
  fields: readonly Field[],
  control: (field: EditField) => unknown,
  bind: FieldBinder,
  properties: Properties,
): unknown[] {
  const children: unknown[] = [];
  let rows: unknown[] = [];
  const flush = (): void => {
    if (rows.length > 0) children.push({ type: 'keyValue', items: rows });
    rows = [];
  };
  for (const field of fields) {
    if ('field' in field) {
      flush();
      const node = control(field);
      if (!isRecord(node)) throw new Error('a control lowers to a node');
      const required =
        field.requiredWhen === undefined
          ? node
          : { ...node, requiredWhen: lowerCondition(field.requiredWhen, bind.field) };
      const test = field.visibleWhen && lowerCondition(field.visibleWhen, bind.field);
      // oxlint-disable-next-line unicorn/no-thenable -- a UI tree `when` node
      children.push(test === undefined ? required : { type: 'when', test, then: required });
    } else if ('value' in field && isComputedValue(field.value)) {
      rows.push(displayRow(field, bind, properties));
    }
  }
  flush();
  return children;
}

/** A key-value row of a computed value, with its format and `when`. */
export function displayRow(
  field: DisplayField,
  bind: FieldBinder,
  properties: Properties,
): Record<string, unknown> {
  const value = field.value;
  if (!isComputedValue(value)) throw new Error('displayRow lowers computed values only');
  const lowered = lowerComputation(value.compute, bind, properties);
  const format = computedFormat(lowered.type);
  return {
    label: field.label,
    value: lowered.expression,
    ...(format === undefined ? {} : { format }),
    ...(field.visibleWhen === undefined
      ? {}
      : { when: lowerCondition(field.visibleWhen, bind.field) }),
  };
}

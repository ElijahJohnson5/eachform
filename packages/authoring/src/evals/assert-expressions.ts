/**
 * Eval assertions on computed values and conditions (ADR-0037): that an entry of a view shows or
 * is required depending on a field (or no longer does), and that a view computes a value of the
 * asked kind from the asked fields. Structure only, never wording beyond a label fragment.
 */

import type {
  FeaturePlan,
  PlanComputation,
  PlanComputeOperand,
  PlanRecordCondition,
} from '@eachform/protocol';

import { entriesOf, pageOf, recordFieldOf, viewOf } from '../ops/access.ts';
import type { ViewField } from '../ops/types.ts';

export type ExpressionAssertion =
  | {
      readonly kind: 'condition';
      readonly page: string;
      readonly view: string;
      /** The entry: the one for this record field … */
      readonly field?: string;
      /** … or the one whose label contains this. */
      readonly labelIncludes?: string;
      readonly rule: 'visibleWhen' | 'requiredWhen';
      /** The condition reads this field (`false`: the entry has no such rule). */
      readonly on: string | false;
      /** Some comparison of `on` compares with this value (equals or one of). */
      readonly value?: string;
      /** Some comparison of `on` is this one (`before`, `isSet` …). */
      readonly comparator?: string;
    }
  | {
      readonly kind: 'computed';
      readonly page: string;
      readonly view: string;
      readonly labelIncludes: string;
      /** The outermost operation. */
      readonly op: 'add' | 'subtract' | 'multiply' | 'daysBetween';
      /** Record fields the computation reads (all of them, any order). */
      readonly fields?: readonly string[];
      /** It reads the record's creation or update time. */
      readonly record?: 'createdAt' | 'updatedAt';
      /** It reads today. */
      readonly today?: boolean;
    };

const has = (text: string, part: string): boolean =>
  text.toLowerCase().includes(part.toLowerCase());

function entriesIn(plan: FeaturePlan, page: string, view: string): readonly ViewField[] {
  const found = pageOf(plan, page);
  const located = found === undefined ? undefined : viewOf(found, view);
  return located === undefined ? [] : entriesOf(located.view);
}

/** Every field comparison in a condition. */
function leaves(condition: PlanRecordCondition): Extract<PlanRecordCondition, { field: string }>[] {
  if ('all' in condition) return condition.all.flatMap(leaves);
  if ('any' in condition) return condition.any.flatMap(leaves);
  return [condition];
}

/** Every operand a computation reads, nested ones included. */
function operands(computation: PlanComputation): PlanComputeOperand[] {
  const own: readonly PlanComputeOperand[] =
    'add' in computation
      ? computation.add
      : 'subtract' in computation
        ? computation.subtract
        : 'multiply' in computation
          ? computation.multiply
          : computation.daysBetween;
  const out: PlanComputeOperand[] = [];
  for (const operand of own) {
    out.push(operand);
    const leaf =
      'field' in operand || 'record' in operand || 'const' in operand || 'today' in operand;
    if (!leaf) out.push(...operands(operand));
  }
  return out;
}

function failedCondition(
  assertion: Extract<ExpressionAssertion, { kind: 'condition' }>,
  after: FeaturePlan,
): string | undefined {
  const entry = entriesIn(after, assertion.page, assertion.view).find((item) =>
    assertion.field === undefined
      ? has(item.label, assertion.labelIncludes ?? '')
      : recordFieldOf(item) === assertion.field,
  );
  const which = assertion.field ?? assertion.labelIncludes ?? '';
  if (entry === undefined) return `${assertion.view} shows no ${which}`;
  const rule: unknown = Reflect.get(entry, assertion.rule);
  if (assertion.on === false) {
    return rule === undefined ? undefined : `${which} still has ${assertion.rule}`;
  }
  if (rule === undefined) return `${which} has no ${assertion.rule}`;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the plan passed the checker
  const found = leaves(rule as PlanRecordCondition).filter((leaf) => leaf.field === assertion.on);
  if (found.length === 0) return `${which}'s ${assertion.rule} does not read ${assertion.on}`;
  if (
    assertion.comparator !== undefined &&
    !found.some((leaf) => Object.hasOwn(leaf, assertion.comparator ?? ''))
  ) {
    return `${which}'s ${assertion.rule} does not use ${assertion.comparator}`;
  }
  if (
    assertion.value !== undefined &&
    !found.some(
      (leaf) =>
        leaf.equals === assertion.value || leaf.oneOf?.includes(assertion.value ?? '') === true,
    )
  ) {
    return `${which}'s ${assertion.rule} does not compare ${assertion.on} with ${assertion.value}`;
  }
  return undefined;
}

function failedComputed(
  assertion: Extract<ExpressionAssertion, { kind: 'computed' }>,
  after: FeaturePlan,
): string | undefined {
  const entry = entriesIn(after, assertion.page, assertion.view).find(
    (item) =>
      has(item.label, assertion.labelIncludes) && 'value' in item && 'compute' in item.value,
  );
  if (entry === undefined || !('value' in entry) || !('compute' in entry.value)) {
    return `${assertion.view} computes no “${assertion.labelIncludes}”`;
  }
  const compute = entry.value.compute;
  if (!(assertion.op in compute)) return `“${entry.label}” is not ${assertion.op}`;
  const read = operands(compute);
  const fields = new Set(read.flatMap((operand) => ('field' in operand ? [operand.field] : [])));
  const missing = (assertion.fields ?? []).filter((field) => !fields.has(field));
  if (missing.length > 0) return `“${entry.label}” does not read ${missing.join(', ')}`;
  if (
    assertion.record !== undefined &&
    !read.some((operand) => 'record' in operand && operand.record === assertion.record)
  ) {
    return `“${entry.label}” does not read ${assertion.record}`;
  }
  if (assertion.today === true && !read.some((operand) => 'today' in operand)) {
    return `“${entry.label}” does not read today`;
  }
  return undefined;
}

/** Why an expression assertion does not hold on `after`, or `undefined` when it does. */
export function failedExpressionAssertion(
  assertion: ExpressionAssertion,
  after: FeaturePlan,
): string | undefined {
  return assertion.kind === 'condition'
    ? failedCondition(assertion, after)
    : failedComputed(assertion, after);
}

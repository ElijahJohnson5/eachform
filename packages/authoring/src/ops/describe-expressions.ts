/**
 * Computed values and conditions (ADR-0037) in product language, for changelog lines, the review
 * and Studio's outline: "Quantity × Unit price", "the days since the record was created",
 * "Status is Rejected", "Due is before today and Status is Open". Fields read as they are labelled
 * in the view (else elsewhere in the plan), choices as their option labels. Never IDs.
 */

import type {
  FeaturePlan,
  PlanComputation,
  PlanComputeOperand,
  PlanRecordCondition,
  PlanView,
} from '@eachform/protocol';

import { collectionOf, entriesOf, recordFieldOf, viewCollection } from './access.ts';
import { choiceLabel, fieldLabel, list, quote } from './describe.ts';
import type { ViewField } from './types.ts';

/** Where an expression is read: the plan and the view it is in. */
export interface ExpressionPlace {
  readonly plan: FeaturePlan;
  readonly view: PlanView;
}

const collectionIn = (place: ExpressionPlace): string => viewCollection(place.view) ?? '';

function entryOf(place: ExpressionPlace, field: string): ViewField | undefined {
  return entriesOf(place.view).find((entry) => recordFieldOf(entry) === field);
}

/** A field as the view labels it (else as the plan does). */
export function fieldIn(place: ExpressionPlace, field: string): string {
  return entryOf(place, field)?.label ?? fieldLabel(place.plan, collectionIn(place), field);
}

/** A stored value of `field` in words: a choice's option label, yes/no, an amount. */
function valueIn(place: ExpressionPlace, field: string, value: unknown): string {
  if (typeof value === 'string') {
    const options = entryOf(place, field);
    const own =
      options !== undefined && 'options' in options && options.options !== undefined
        ? Object.hasOwn(options.options, value)
          ? options.options[value]
          : undefined
        : undefined;
    return own ?? choiceLabel(place.plan, collectionIn(place), field, value);
  }
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number') {
    const schema = collectionOf(place.plan, collectionIn(place))?.record.properties[field];
    if (schema?.type === 'integer' && 'kind' in schema && schema.kind === 'money') {
      return amount(value, schema.currency ?? '');
    }
    return String(value);
  }
  return 'empty';
}

/** Minor units of `currency` as an amount: `1250` USD → `USD 12.50`. */
function amount(minor: number, currency: string): string {
  let digits = 2;
  try {
    digits =
      new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
        .maximumFractionDigits ?? 2;
  } catch {
    // An unknown currency code reads with two decimals.
  }
  return `${currency} ${(minor / 10 ** digits).toFixed(digits)}`;
}

const SYMBOLS = { add: ' + ', subtract: ' − ', multiply: ' × ' } as const;

function operandWords(
  place: ExpressionPlace,
  operand: PlanComputeOperand,
  nested: boolean,
): string {
  if ('field' in operand) return fieldIn(place, operand.field);
  if ('record' in operand) {
    return operand.record === 'createdAt' ? 'when the record was created' : 'its last change';
  }
  if ('const' in operand) return String(operand.const);
  if ('today' in operand) return 'today';
  const words = computationWords(place, operand);
  return nested ? `(${words})` : words;
}

/** What a day operand of `daysBetween` is, as the end of "the days since …". */
function since(place: ExpressionPlace, operand: PlanComputeOperand | undefined): string {
  if (operand === undefined) return '';
  if ('record' in operand) {
    return operand.record === 'createdAt' ? 'the record was created' : 'the record last changed';
  }
  return operandWords(place, operand, true);
}

/** A computation in words: "Quantity × Unit price", "the days since the record was created". */
export function computationWords(place: ExpressionPlace, computation: PlanComputation): string {
  if ('daysBetween' in computation) {
    const [from, to] = computation.daysBetween;
    if (to !== undefined && 'today' in to) return `the days since ${since(place, from)}`;
    if (from !== undefined && 'today' in from) return `the days until ${since(place, to)}`;
    return `the days from ${since(place, from)} to ${since(place, to)}`;
  }
  const [op, operands] =
    'add' in computation
      ? (['add', computation.add] as const)
      : 'subtract' in computation
        ? (['subtract', computation.subtract] as const)
        : (['multiply', computation.multiply] as const);
  return operands.map((operand) => operandWords(place, operand, true)).join(SYMBOLS[op]);
}

/** A computed value as a sentence: "“Total” is Quantity × Unit price". */
export function computedSentence(
  place: ExpressionPlace,
  label: string,
  computation: PlanComputation,
): string {
  return 'daysBetween' in computation
    ? `${quote(label)} counts ${computationWords(place, computation)}`
    : `${quote(label)} is ${computationWords(place, computation)}`;
}

/** A condition in words: "Status is Rejected", "Due is before today and Status is Open". */
export function conditionWords(place: ExpressionPlace, condition: PlanRecordCondition): string {
  if ('all' in condition || 'any' in condition) {
    const items = 'all' in condition ? condition.all : condition.any;
    const parts = items.map((item) =>
      'all' in item || 'any' in item
        ? `(${conditionWords(place, item)})`
        : conditionWords(place, item),
    );
    return list(parts, 'all' in condition ? 'and' : 'or');
  }
  const field = condition.field;
  const name = fieldIn(place, field);
  const value = (item: unknown): string => valueIn(place, field, item);
  if (condition.equals !== undefined) return `${name} is ${value(condition.equals)}`;
  if (condition.notEquals !== undefined) return `${name} is not ${value(condition.notEquals)}`;
  if (condition.oneOf !== undefined) {
    return `${name} is ${list(condition.oneOf.map(value), 'or')}`;
  }
  if (condition.isSet !== undefined) {
    return condition.isSet ? `${name} is filled in` : `${name} is empty`;
  }
  if (condition.greaterThan !== undefined) {
    return `${name} is more than ${value(condition.greaterThan)}`;
  }
  if (condition.lessThan !== undefined) return `${name} is less than ${value(condition.lessThan)}`;
  if (condition.before !== undefined) return `${name} is before ${condition.before}`;
  return `${name} is after ${condition.after ?? 'today'}`;
}

/** Every computed value and condition of a view, as sentences, in entry order. */
export function viewRuleSentences(place: ExpressionPlace): string[] {
  const out: string[] = [];
  for (const entry of entriesOf(place.view)) {
    const label = quote(entry.label);
    if ('value' in entry && 'compute' in entry.value) {
      out.push(computedSentence(place, entry.label, entry.value.compute));
    }
    if ('visibleWhen' in entry && entry.visibleWhen !== undefined) {
      out.push(`${label} shows only when ${conditionWords(place, entry.visibleWhen)}`);
    }
    if ('requiredWhen' in entry && entry.requiredWhen !== undefined) {
      out.push(`${label} is required when ${conditionWords(place, entry.requiredWhen)}`);
    }
  }
  return out;
}

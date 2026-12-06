// Conditions and computed values in edit mode (ADR-0037): the sentence a person builds ("Show
// Reason only when Status is Rejected", "Total = Quantity × Unit price") as the plan's condition
// or computation, and the operation batches that save them. Pure; the host's engine checks every
// batch again and says no in plain words when one does not apply.

import type { Batch } from './edit-ops.ts';
import type {
  Comparator,
  ConditionField,
  OutlineField,
  OutlinePage,
  OutlineView,
  RuleComputation,
  RuleCondition,
} from './types.ts';

/** Which rule of an entry: when it shows, or when a form field must be filled in. */
export type RuleKind = 'visibleWhen' | 'requiredWhen';

const batch = (...ops: readonly Readonly<Record<string, unknown>>[]): Batch => ({
  opsVersion: 1,
  ops,
});

/** How each comparison reads in the sentence after the field's name. */
export const COMPARATOR_WORDS: Readonly<Record<Comparator, string>> = {
  equals: 'is',
  notEquals: 'is not',
  oneOf: 'is one of',
  isSet: 'is filled in',
  greaterThan: 'is more than',
  lessThan: 'is less than',
  before: 'is before',
  after: 'is after',
};

/** A comparison as the sentence offers it: the plan's comparators, with "is empty" split out. */
export type Comparison = Comparator | 'isEmpty';

export function comparisonsOf(field: ConditionField): Comparison[] {
  return field.comparators.flatMap((comparator): Comparison[] =>
    comparator === 'isSet' ? ['isSet', 'isEmpty'] : [comparator],
  );
}

export function comparisonWords(comparison: Comparison): string {
  return comparison === 'isEmpty' ? 'is empty' : COMPARATOR_WORDS[comparison];
}

/** Whether a comparison takes a value after it. */
export function takesValue(comparison: Comparison): boolean {
  return comparison !== 'isSet' && comparison !== 'isEmpty';
}

/** The sentence as typed: the field, the comparison and the value(s), as text. */
export interface Sentence {
  readonly field: string;
  readonly comparison: Comparison;
  /** A choice, a number or amount as typed, a date `YYYY-MM-DD`, `today`, `true`/`false`. */
  readonly value: string;
  /** `oneOf`: the chosen choices. */
  readonly values: readonly string[];
}

/** Decimal places of `currency` (2 when unknown). */
export function currencyDigits(currency: string | undefined): number {
  if (currency === undefined) return 2;
  try {
    return (
      new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
        .maximumFractionDigits ?? 2
    );
  } catch {
    return 2;
  }
}

/** An amount typed in major units ("12.50", "1,200") as whole minor units, or `null`. */
export function minorUnits(text: string, currency: string | undefined): number | null {
  const cleaned = text.replaceAll(/[\s,]/g, '');
  const digits = currencyDigits(currency);
  const match = /^(-?)(\d+)(?:\.(\d*))?$/.exec(cleaned);
  if (match === null) return null;
  const [, sign = '', whole = '', fraction = ''] = match;
  if (fraction.length > digits) return null;
  const minor = Number(whole) * 10 ** digits + Number(fraction.padEnd(digits, '0') || '0');
  if (!Number.isSafeInteger(minor)) return null;
  return sign === '-' ? -minor : minor;
}

/** The value a condition compares with, typed like the field; `null` when it is not one yet. */
function valueOf(field: ConditionField, text: string): string | number | boolean | null {
  switch (field.type) {
    case 'number': {
      const number = Number(text.replaceAll(',', ''));
      return text.trim() === '' || !Number.isFinite(number) ? null : number;
    }
    case 'money':
      return minorUnits(text, field.currency);
    case 'boolean':
      return text === 'true' ? true : text === 'false' ? false : null;
    case 'date':
    case 'dateTime':
      return text === 'today' || /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
    case 'choice':
      return field.choices?.some((choice) => choice.value === text) ? text : null;
    default:
      return text.trim() === '' ? null : text;
  }
}

/** The plan condition of a finished sentence, or `null` while something is missing. */
export function conditionOf(
  sentence: Sentence,
  fields: readonly ConditionField[],
): RuleCondition | null {
  const field = fields.find((item) => item.field === sentence.field);
  if (field === undefined) return null;
  const name = field.field;
  switch (sentence.comparison) {
    case 'isSet':
      return { field: name, isSet: true };
    case 'isEmpty':
      return { field: name, isSet: false };
    case 'oneOf': {
      const chosen = sentence.values.filter((value) => valueOf(field, value) !== null);
      return chosen.length === 0 ? null : { field: name, oneOf: chosen };
    }
    default: {
      const value = valueOf(field, sentence.value);
      if (value === null) return null;
      return { field: name, [sentence.comparison]: value };
    }
  }
}

/** The sentence a saved single comparison reads as, or `null` for `all`/`any` (shown as text). */
export function sentenceOf(
  condition: RuleCondition,
  fields: readonly ConditionField[],
): Sentence | null {
  const name = condition['field'];
  const field = fields.find((item) => item.field === name);
  if (typeof name !== 'string' || field === undefined) return null;
  const text = (value: unknown): string => {
    if (field.type === 'money' && typeof value === 'number') {
      const digits = currencyDigits(field.currency);
      return (value / 10 ** digits).toFixed(digits);
    }
    return typeof value === 'string' ? value : String(value);
  };
  for (const comparator of field.comparators) {
    const value = condition[comparator];
    if (value === undefined) continue;
    if (comparator === 'isSet') {
      return {
        field: name,
        comparison: value === false ? 'isEmpty' : 'isSet',
        value: '',
        values: [],
      };
    }
    if (comparator === 'oneOf' && Array.isArray(value)) {
      return { field: name, comparison: 'oneOf', value: '', values: value.map(text) };
    }
    return { field: name, comparison: comparator, value: text(value), values: [] };
  }
  return null;
}

/** A fresh sentence about `field`: its first comparison, its first choice when it has some. */
export function startSentence(field: ConditionField): Sentence {
  const [comparison = 'isSet'] = comparisonsOf(field);
  const first = field.choices?.[0]?.value ?? (field.type === 'boolean' ? 'true' : '');
  return { field: field.field, comparison, value: first, values: [] };
}

/**
 * The fields a rule of `entry` may read: never the entry itself; for "show only when" in a form,
 * only the fields above it (a person answers those first).
 */
export function readableFields(
  view: OutlineView,
  entry: OutlineField,
  rule: RuleKind,
): ConditionField[] {
  const fields = (view.conditionFields ?? []).filter((field) => field.field !== entry.field);
  const form = view.kind === 'edit' || view.kind === 'create';
  if (!form || rule === 'requiredWhen') return fields;
  const above = new Set<string>();
  for (const shown of view.fields) {
    if (shown.key === entry.key) break;
    if (shown.field !== null) above.add(shown.field);
  }
  return fields.filter((field) => above.has(field.field));
}

/** Saves (or, with `null`, removes) one rule of an entry. */
export function setRule(
  page: OutlinePage,
  view: OutlineView,
  entry: OutlineField,
  rule: RuleKind,
  condition: RuleCondition | null,
): Batch {
  return batch({
    op: 'setFieldCondition',
    page: page.id,
    view: view.id,
    ...(entry.field === null ? { label: entry.label } : { field: entry.field }),
    rule,
    condition,
  });
}

// --- Computed values ---------------------------------------------------------------------------

/** How two values combine. */
export type Operation = 'multiply' | 'add' | 'subtract' | 'daysBetween';

export const OPERATION_WORDS: Readonly<Record<Operation, string>> = {
  multiply: '×',
  add: '+',
  subtract: '−',
  daysBetween: 'days from … to',
};

/** One side of a computation, as picked: a field, `today`, when the record was created, a number. */
export type OperandChoice =
  | { readonly kind: 'field'; readonly field: string }
  | { readonly kind: 'today' }
  | { readonly kind: 'created' }
  | { readonly kind: 'number'; readonly text: string };

/** The fields a computation may use: amounts and numbers, or dates for days between. */
export function computableFields(view: OutlineView, operation: Operation): ConditionField[] {
  return (view.conditionFields ?? []).filter((field) =>
    operation === 'daysBetween'
      ? field.type === 'date' || field.type === 'dateTime'
      : field.computable && (field.type === 'number' || field.type === 'money'),
  );
}

function operand(choice: OperandChoice): Readonly<Record<string, unknown>> | null {
  switch (choice.kind) {
    case 'field':
      return choice.field === '' ? null : { field: choice.field };
    case 'today':
      return { today: true };
    case 'created':
      return { record: 'createdAt' };
    default: {
      const number = Number(choice.text.replaceAll(',', ''));
      return choice.text.trim() === '' || !Number.isFinite(number) ? null : { const: number };
    }
  }
}

/** The plan computation of two picked operands, or `null` while one is missing. */
export function computationOf(
  operation: Operation,
  left: OperandChoice,
  right: OperandChoice,
): RuleComputation | null {
  const a = operand(left);
  const b = operand(right);
  return a === null || b === null ? null : { [operation]: [a, b] };
}

/** What a computation reads as before it is saved ("Quantity × Unit price"). */
export function computationText(
  operation: Operation,
  left: OperandChoice,
  right: OperandChoice,
  fields: readonly ConditionField[],
): string {
  const words = (choice: OperandChoice): string => {
    switch (choice.kind) {
      case 'field':
        return fields.find((field) => field.field === choice.field)?.label ?? '…';
      case 'today':
        return 'today';
      case 'created':
        return operation === 'daysBetween' ? 'the record was created' : 'when it was created';
      default:
        return choice.text.trim() === '' ? '…' : choice.text.trim();
    }
  };
  if (operation === 'daysBetween') {
    if (right.kind === 'today') return `the days since ${words(left)}`;
    if (left.kind === 'today') return `the days until ${words(right)}`;
    return `the days from ${words(left)} to ${words(right)}`;
  }
  return `${words(left)} ${OPERATION_WORDS[operation]} ${words(right)}`;
}

/** Adds a computed value to a view, after its other entries. */
export function addComputed(
  page: OutlinePage,
  view: OutlineView,
  label: string,
  compute: RuleComputation,
): Batch {
  return batch({ op: 'addComputedField', page: page.id, view: view.id, label, compute });
}

/** Removes a computed value (by its label). */
export function removeComputed(page: OutlinePage, view: OutlineView, entry: OutlineField): Batch {
  return batch({ op: 'removeComputedField', page: page.id, view: view.id, label: entry.label });
}

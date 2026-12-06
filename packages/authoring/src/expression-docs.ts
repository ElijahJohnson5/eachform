/**
 * How to write computed values and conditions (ADR-0037) when the host evaluates them (its
 * catalog's `storage.expressions`), for the model's catalog search (`tool-catalog.ts`).
 */

const DOCS: Readonly<Record<'conditions' | 'computed', Readonly<Record<string, string>>>> = {
  computed: {
    how: 'addComputedField { page, view, label, compute, before? } shows a value computed from the record in a list, detail, edit or create view (not over host resources, not in actions). removeComputedField { page, view, label } removes it.',
    compute:
      'Exactly one of { "add": [a, b, …] } (2–8), { "subtract": [a, b] }, { "multiply": [a, b] }, { "daysBetween": [from, to] }. Operands: { "field": <top-level number, amount or date field> }, { "record": "createdAt" | "updatedAt" } (not in a create form), { "const": <number> }, { "today": true }, or a nested computation (3 deep at most).',
    types:
      'Amounts add and subtract only in one currency; an amount times a number is an amount rounded to whole cents; an amount times an amount is refused. daysBetween counts whole days from `from` to `to` (positive when `to` is later).',
    forms:
      'In an edit or create form a computation reads the form’s own fields as they are typed: every field it uses must be a field of that form.',
    examples:
      'Total: { "multiply": [{ "field": "quantity" }, { "field": "unitPrice" }] }. Days open: { "daysBetween": [{ "record": "createdAt" }, { "today": true }] }.',
  },
  conditions: {
    how: 'setFieldCondition { page, view, field | label, rule: "visibleWhen" | "requiredWhen", condition | null }: show an entry, or require a form field, only when the condition holds; null removes it. Name the entry by `field`, or by `label` for a computed value.',
    condition:
      '{ "field": <top-level field>, one comparison: "equals" | "notEquals": value, "oneOf": [values], "isSet": true | false, "greaterThan" | "lessThan": number (numbers and amounts), "before" | "after": "today" | "YYYY-MM-DD" (dates) }, or { "all": [...] } / { "any": [...] } (2 deep at most).',
    rules:
      'In a form, visibleWhen reads only fields above the entry (move the field it depends on higher), and every field read must be in the form. requiredWhen only on a form field the record does not always require. A hidden field is not saved.',
    examples:
      'Reason only when rejected: { "field": "status", "equals": "rejected" }. Overdue: { "all": [{ "field": "due", "before": "today" }, { "field": "status", "notEquals": "done" }] }.',
  },
};

/** How to write what the host evaluates (empty when it evaluates neither). */
export function expressionDocs(
  expressions: readonly ('conditions' | 'computed')[],
): Record<string, Readonly<Record<string, string>>> {
  return Object.fromEntries(expressions.map((name) => [name, DOCS[name]]));
}

/** Words a catalog search for computed values or conditions matches. */
export function expressionSearchWords(expressions: readonly ('conditions' | 'computed')[]): string {
  return [
    expressions.includes('computed') ? ' computed calculated formula total sum days open age' : '',
    expressions.includes('conditions')
      ? ' conditional condition show when hide when required when depends'
      : '',
  ].join('');
}

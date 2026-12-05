/**
 * Applying computed values and conditions (ADR-0037): a view entry's `visibleWhen` /
 * `requiredWhen`, and computed values added or removed by label. Whether the condition or the
 * computation makes sense where it is (fields that exist, types, order in a form, the catalog's
 * `storage.expressions`) is the checker's business after the batch (`check-expressions.ts`).
 */

import type { FeaturePlan } from '@eachform/protocol';

import { asTuple, recordFieldOf } from './access.ts';
import { isFailure, locateEntries } from './apply-pages.ts';
import { choices, exists, failure, missing } from './failures.ts';
import type { OpFailure } from './failures.ts';
import type {
  AddComputedFieldOp,
  RemoveComputedFieldOp,
  SetFieldConditionOp,
  ViewField,
} from './types.ts';

type Result = OpFailure | undefined;

const isComputed = (entry: ViewField): boolean => 'value' in entry && 'compute' in entry.value;

/** The index of the entry for record field `name`, else of the one labelled `name` (or -1). */
export function entryIndex(entries: readonly ViewField[], name: string): number {
  const byField = entries.findIndex((entry) => recordFieldOf(entry) === name);
  return byField >= 0 ? byField : entries.findIndex((entry) => entry.label === name);
}

/** How an entry is addressed by `setFieldCondition` / `before`: its record field, else its label. */
export function entryName(entry: ViewField): { field: string } | { label: string } {
  const field = recordFieldOf(entry);
  return field === undefined ? { label: entry.label } : { field };
}

const names = (entries: readonly ViewField[]): string =>
  choices(entries.map((entry) => recordFieldOf(entry) ?? entry.label));

export function setFieldCondition(plan: FeaturePlan, op: SetFieldConditionOp): Result {
  const found = locateEntries(plan, op.page, op.view);
  if (isFailure(found)) return found;
  if ((op.field === undefined) === (op.label === undefined)) {
    return failure(
      'ops.condition.target',
      'setFieldCondition names its entry by `field` or by `label`, exactly one',
      'Give `field` (the record field the entry shows or asks for), or `label` for a computed value.',
    );
  }
  const entries = found.view.fields;
  const index =
    op.field === undefined
      ? entries.findIndex((entry) => entry.label === op.label)
      : entries.findIndex((entry) => recordFieldOf(entry) === op.field);
  const entry = entries[index];
  if (entry === undefined) {
    const what = op.field === undefined ? `labelled “${op.label ?? ''}”` : `for \`${op.field}\``;
    return missing(
      'field',
      `view \`${op.view}\` of page \`${op.page}\` has no entry ${what}`,
      `Address one of its entries: ${names(entries)}; show a field first with setViewFields or addComputedField.`,
    );
  }
  if (op.condition === null) Reflect.deleteProperty(entry, op.rule);
  // The checker refuses a rule the entry does not take (plan.condition.view).
  else Reflect.set(entry, op.rule, structuredClone(op.condition));
  return undefined;
}

export function addComputedField(plan: FeaturePlan, op: AddComputedFieldOp): Result {
  const found = locateEntries(plan, op.page, op.view);
  if (isFailure(found)) return found;
  const entries = [...found.view.fields];
  if (entries.some((entry) => entry.label === op.label)) {
    return exists(
      'field',
      `view \`${op.view}\` of page \`${op.page}\` already shows “${op.label}”`,
      'Choose another label, or remove the existing computed value with removeComputedField first.',
    );
  }
  const at = op.before === undefined ? entries.length : entryIndex(entries, op.before);
  if (at < 0) {
    return missing(
      'field',
      `view \`${op.view}\` of page \`${op.page}\` has no entry \`${op.before ?? ''}\` to add before`,
      `Name one of its entries: ${names(entries)}, or leave out \`before\` to add it last.`,
    );
  }
  entries.splice(at, 0, { label: op.label, value: { compute: structuredClone(op.compute) } });
  // The checker refuses a computed value the view kind does not take (plan.compute.view).
  found.view.fields = asTuple(entries);
  return undefined;
}

export function removeComputedField(plan: FeaturePlan, op: RemoveComputedFieldOp): Result {
  const found = locateEntries(plan, op.page, op.view);
  if (isFailure(found)) return found;
  const entries = [...found.view.fields];
  const index = entries.findIndex((entry) => entry.label === op.label && isComputed(entry));
  if (index < 0) {
    const computed = entries.filter(isComputed).map((entry) => entry.label);
    return missing(
      'field',
      `view \`${op.view}\` of page \`${op.page}\` has no computed value “${op.label}”`,
      computed.length === 0
        ? 'It shows no computed values; hide other fields with setViewFields.'
        : `Remove one of its computed values: ${choices(computed)}.`,
    );
  }
  entries.splice(index, 1);
  found.view.fields = asTuple(entries);
  return undefined;
}

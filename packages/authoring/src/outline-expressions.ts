/**
 * Computed values and conditions (ADR-0037) in Studio's edit-mode outline: each entry's
 * `visibleWhen`, `requiredWhen` and computed value with how it reads, and per view the fields a
 * condition or computation may read (in a form: its controls, in order; a `visibleWhen` reads only
 * those above its entry) with the comparisons each type has.
 */

import type {
  FeaturePlan,
  PlanCollection,
  PlanComputation,
  PlanRecordCondition,
  PlanView,
} from '@eachform/protocol';

import { entriesOf, isCollectionView, recordFieldOf } from './ops/access.ts';
import { computationWords, conditionWords, fieldIn } from './ops/describe-expressions.ts';
import { choiceLabel } from './ops/describe.ts';
import type { ViewField } from './ops/types.ts';

/** A condition as it is in the plan (sent back in `setFieldCondition`) and how it reads. */
export interface OutlineRule {
  readonly condition: PlanRecordCondition;
  /** "Shows only when Status is Rejected", "Required when Quantity is more than 0". */
  readonly text: string;
}

/** A computed value as it is in the plan and how it reads. */
export interface OutlineComputed {
  readonly compute: PlanComputation;
  /** "Quantity × Unit price", "the days since the record was created". */
  readonly text: string;
}

/** What an entry's rules add to its outline field. */
export interface OutlineFieldRules {
  readonly visibleWhen?: OutlineRule;
  readonly requiredWhen?: OutlineRule;
  readonly computed?: OutlineComputed;
}

export type Comparator =
  | 'equals'
  | 'notEquals'
  | 'oneOf'
  | 'isSet'
  | 'greaterThan'
  | 'lessThan'
  | 'before'
  | 'after';

/** A field a condition or a computation of the view may read. */
export interface ConditionField {
  readonly field: string;
  readonly label: string;
  readonly type: 'choice' | 'text' | 'number' | 'money' | 'date' | 'dateTime' | 'boolean' | 'other';
  /** The comparisons a condition on it may make. */
  readonly comparators: readonly Comparator[];
  /** Whether a computation may use it (numbers and amounts; dates in days between). */
  readonly computable: boolean;
  readonly currency?: string;
  readonly choices?: readonly { readonly value: string; readonly label: string }[];
}

const SET: readonly Comparator[] = ['isSet'];
const COMPARATORS: Readonly<Record<ConditionField['type'], readonly Comparator[]>> = {
  choice: ['equals', 'notEquals', 'oneOf', 'isSet'],
  text: ['equals', 'notEquals', 'isSet'],
  number: ['equals', 'notEquals', 'greaterThan', 'lessThan', 'isSet'],
  money: ['equals', 'notEquals', 'greaterThan', 'lessThan', 'isSet'],
  date: ['before', 'after', 'equals', 'isSet'],
  dateTime: ['before', 'after', 'isSet'],
  boolean: ['equals', 'isSet'],
  other: SET,
};

type Property = PlanCollection['record']['properties'][string];

function typeOf(schema: Property): ConditionField['type'] {
  if (schema === undefined) return 'other';
  if (schema.type === 'integer' && 'kind' in schema && schema.kind === 'money') return 'money';
  if (schema.type === 'integer' || schema.type === 'number') return 'number';
  if (schema.type === 'boolean') return 'boolean';
  if (schema.type !== 'string') return 'other';
  if ('enum' in schema && schema.enum !== undefined) return 'choice';
  if ('kind' in schema && schema.kind === 'date') return 'date';
  if ('kind' in schema && schema.kind === 'dateTime') return 'dateTime';
  if ('kind' in schema && schema.kind === 'reference') return 'other';
  return 'text';
}

/** An entry's rules, as the outline shows them. */
export function entryRules(plan: FeaturePlan, view: PlanView, entry: ViewField): OutlineFieldRules {
  const place = { plan, view };
  return {
    ...('visibleWhen' in entry && entry.visibleWhen !== undefined
      ? {
          visibleWhen: {
            condition: entry.visibleWhen,
            text: `Shows only when ${conditionWords(place, entry.visibleWhen)}`,
          },
        }
      : {}),
    ...('requiredWhen' in entry && entry.requiredWhen !== undefined
      ? {
          requiredWhen: {
            condition: entry.requiredWhen,
            text: `Required when ${conditionWords(place, entry.requiredWhen)}`,
          },
        }
      : {}),
    ...('value' in entry && 'compute' in entry.value
      ? {
          computed: {
            compute: entry.value.compute,
            text: computationWords(place, entry.value.compute),
          },
        }
      : {}),
  };
}

/**
 * The fields a condition or computation of a list, detail, edit or create view may read: in a
 * form its controls in order, else every field of the record but its anchor.
 */
export function conditionFields(
  plan: FeaturePlan,
  view: PlanView,
  definition: PlanCollection,
): ConditionField[] {
  if (!isCollectionView(view) || view.kind === 'action') return [];
  const form = view.kind === 'edit' || view.kind === 'create';
  const names = form
    ? entriesOf(view).flatMap((entry) => ('field' in entry ? [entry.field] : []))
    : Object.keys(definition.record.properties).filter((name) => name !== definition.anchor.field);
  const place = { plan, view };
  return names.flatMap((name) => {
    if (!Object.hasOwn(definition.record.properties, name)) return [];
    const schema = definition.record.properties[name];
    const type = typeOf(schema);
    const shown = entriesOf(view).find((entry) => recordFieldOf(entry) === name);
    return [
      {
        field: name,
        label: shown?.label ?? fieldIn(place, name),
        type,
        comparators: COMPARATORS[type],
        computable: ['number', 'money', 'date', 'dateTime'].includes(type),
        ...(schema !== undefined && type === 'money' && 'currency' in schema
          ? { currency: schema.currency ?? '' }
          : {}),
        ...(schema?.type === 'string' && 'enum' in schema && schema.enum !== undefined
          ? {
              choices: schema.enum.map((value) => ({
                value,
                label: choiceLabel(plan, view.collection, name, value),
              })),
            }
          : {}),
      },
    ];
  });
}

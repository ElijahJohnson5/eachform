/**
 * Summaries over field kinds (ADR-0035 with ADR-0036): a sum of a `money` field shows as money in
 * the field's currency without the author repeating it, and a breakdown by a choice field reads
 * the labels the plan's forms and lists give its values. Both apply only where the plan has a
 * money field or labelled choices, so plans without them lower as before.
 */

import type { FeaturePlan, PlanCollection } from '@eachform/protocol';

import { pageViews } from './binding.ts';

/** The ISO 4217 currency of field `field` when it is a `money` field. */
export function moneyCurrency(
  collection: PlanCollection,
  field: string | undefined,
): string | undefined {
  if (field === undefined || !Object.hasOwn(collection.record.properties, field)) return undefined;
  const property = collection.record.properties[field];
  return property?.type === 'integer' && property.kind === 'money' ? property.currency : undefined;
}

/**
 * The number format of a summary tile or group: as the author wrote it, or for a sum of a money
 * field `money` in the field's currency (a currency the author left out is the field's).
 */
export function summaryFormat(
  collection: PlanCollection,
  item: {
    readonly op: string;
    readonly field?: string;
    readonly format?: string;
    readonly currency?: string;
  },
): { format?: string; currency?: string } {
  const currency = item.op === 'sum' ? moneyCurrency(collection, item.field) : undefined;
  if (currency !== undefined && (item.format === undefined || item.format === 'money')) {
    return { format: 'money', currency: item.currency ?? currency };
  }
  return {
    ...(item.format === undefined ? {} : { format: item.format }),
    ...(item.currency === undefined ? {} : { currency: item.currency }),
  };
}

/** Most labels a summary group takes, and the longest value it labels (the ui-tree's bounds). */
const MAX_GROUP_OPTIONS = 32;
const MAX_GROUP_KEY = 64;

/**
 * Labels for the values of choice field `field` of `collection`, as the plan's form controls and
 * shown values label them (first label wins), or `undefined` when none does or they would not fit
 * a summary group. Unlabelled values read in words in the renderer.
 */
export function choiceLabelsOf(
  plan: FeaturePlan,
  collection: string,
  field: string,
): Record<string, string> | undefined {
  const property = plan.collections?.[collection]?.record.properties[field];
  if (property?.type !== 'string' || property.enum === undefined) return undefined;
  const values = new Set(property.enum);
  const labels: Record<string, string> = {};
  for (const page of Object.values(plan.pages)) {
    if (page === undefined) continue;
    for (const { view } of pageViews(page, '')) {
      if (!('collection' in view) || view.collection !== collection || !('fields' in view))
        continue;
      for (const entry of view.fields) {
        const shown =
          'field' in entry
            ? entry.field
            : 'value' in entry && !('compute' in entry.value)
              ? entry.value.field
              : undefined;
        if (shown !== field || !('options' in entry) || entry.options === undefined) continue;
        for (const [value, label] of Object.entries(entry.options)) {
          if (label !== undefined && values.has(value) && !Object.hasOwn(labels, value)) {
            labels[value] = label;
          }
        }
      }
    }
  }
  const keys = Object.keys(labels);
  if (keys.length === 0 || keys.length > MAX_GROUP_OPTIONS) return undefined;
  return keys.some((key) => key.length > MAX_GROUP_KEY) ? undefined : labels;
}

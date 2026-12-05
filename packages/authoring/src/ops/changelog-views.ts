/**
 * Changelog lines of `setViewFields`: what the new field list shows, hides, renames, displays
 * differently or reorders, compared entry by entry (an entry is identified by what it shows).
 */

import { canonicalize } from '@eachform/protocol';
import type { FeaturePlan } from '@eachform/protocol';

import { entriesOf, entryKey, isDisplayField, pageOf, viewOf } from './access.ts';
import { placeName, quote } from './describe.ts';
import type { SetViewFieldsOp, ViewField } from './types.ts';

function fieldsOf(plan: FeaturePlan, page: string, view: string): readonly ViewField[] {
  const found = pageOf(plan, page);
  const located = found === undefined ? undefined : viewOf(found, view)?.view;
  return located === undefined ? [] : entriesOf(located);
}

function optionsOf(entry: ViewField): string {
  return 'options' in entry ? canonicalize(entry.options ?? null) : 'null';
}

function displayOf(entry: ViewField): string {
  return isDisplayField(entry) ? (entry.display ?? 'text') : 'text';
}

/** The keys of `entries` that are also in `other`, in order. */
function kept(entries: readonly ViewField[], other: ReadonlySet<string>): string[] {
  return entries.map(entryKey).filter((key) => other.has(key));
}

export function viewFieldLines(
  before: FeaturePlan,
  after: FeaturePlan,
  op: SetViewFieldsOp,
): string[] {
  const place = placeName(after, op.page, op.view);
  const old = fieldsOf(before, op.page, op.view);
  const next = fieldsOf(after, op.page, op.view);
  const oldByKey = new Map(old.map((entry) => [entryKey(entry), entry]));
  const nextKeys = new Set(next.map(entryKey));
  const lines: string[] = [];
  for (const entry of next) {
    const previous = oldByKey.get(entryKey(entry));
    if (previous === undefined) {
      lines.push(`Showed ${quote(entry.label)} on ${place}`);
      continue;
    }
    if (previous.label !== entry.label) {
      lines.push(`Renamed ${quote(previous.label)} to ${quote(entry.label)} on ${place}`);
    }
    if (displayOf(previous) !== displayOf(entry)) {
      const how = displayOf(entry) === 'badge' ? 'as a badge' : 'as plain text';
      lines.push(`Showed ${quote(entry.label)} ${how} on ${place}`);
    }
    if (optionsOf(previous) !== optionsOf(entry)) {
      lines.push(`Changed the choice labels of ${quote(entry.label)} on ${place}`);
    }
  }
  for (const entry of old) {
    if (!nextKeys.has(entryKey(entry))) lines.push(`Hid ${quote(entry.label)} on ${place}`);
  }
  const oldOrder = kept(old, nextKeys);
  const nextOrder = kept(next, new Set(oldByKey.keys()));
  if (oldOrder.join('\n') !== nextOrder.join('\n')) lines.push(`Reordered the fields on ${place}`);
  return lines.length > 0 ? lines : [`Kept the fields on ${place} as they were`];
}

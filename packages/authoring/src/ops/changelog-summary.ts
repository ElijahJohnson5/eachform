/**
 * Changelog lines of summaries (ADR-0036): "Added a summary to Jobs: 3 tiles, grouped by status",
 * and for `setSummaryTiles` / `setSummaryGroups` what was added, removed, renamed, changed or
 * reordered, compared item by item (an item is identified by its id).
 */

import { canonicalize } from '@eachform/protocol';
import type {
  FeaturePlan,
  PlanSummaryGroup,
  PlanSummaryTile,
  SummaryView,
} from '@eachform/protocol';

import { isSummaryView, pageOf, viewOf } from './access.ts';
import { fieldLabel, list, pageName, placeName, quote } from './describe.ts';
import type { SetSummaryGroupsOp, SetSummaryTilesOp } from './types.ts';

/** `Status` → `status` (an acronym such as `SLA` stays). */
function lower(text: string): string {
  const [first = '', second = ''] = text;
  return second === second.toUpperCase() && second !== second.toLowerCase()
    ? text
    : `${first.toLowerCase()}${text.slice(1)}`;
}

/** `3 tiles, grouped by status and by technician`. */
export function summaryShape(plan: FeaturePlan, view: SummaryView): string {
  const tiles = view.tiles?.length ?? 0;
  const parts: string[] = [];
  if (tiles > 0) parts.push(`${tiles} ${tiles === 1 ? 'tile' : 'tiles'}`);
  const groups = (view.groups ?? []).map(
    (group) => `by ${lower(fieldLabel(plan, view.collection, group.by))}`,
  );
  if (groups.length > 0) parts.push(`grouped ${list(groups)}`);
  return parts.join(', ');
}

/** The line of `addView` with a summary. */
export function summaryAddedLine(plan: FeaturePlan, page: string, view: SummaryView): string {
  const what = view.title === undefined ? 'a summary' : `the summary ${quote(view.title)}`;
  const shape = summaryShape(plan, view);
  return `Added ${what} to ${pageName(plan, page)}${shape === '' ? '' : `: ${shape}`}`;
}

type Item = PlanSummaryTile | PlanSummaryGroup;

function summaryIn(plan: FeaturePlan, page: string, view: string): SummaryView | undefined {
  const found = pageOf(plan, page);
  const located = found === undefined ? undefined : viewOf(found, view)?.view;
  return located !== undefined && isSummaryView(located) ? located : undefined;
}

/** What a tile or group counts, without its label and presentation. */
function measureOf(item: Item): string {
  const { id: _id, label: _label, format: _format, currency: _currency, ...rest } = item;
  if ('link' in rest) delete rest.link;
  if ('options' in rest) delete rest.options;
  return canonicalize(rest);
}

function presentationOf(item: Item): string {
  return canonicalize([
    item.format ?? 'number',
    item.currency ?? null,
    'options' in item ? (item.options ?? null) : null,
  ]);
}

function linkOf(item: Item): PlanSummaryTile['link'] {
  return 'link' in item ? item.link : undefined;
}

/** Lines comparing `old` with `next` items of one summary. */
function itemLines(
  plan: FeaturePlan,
  noun: 'tile' | 'breakdown',
  place: string,
  old: readonly Item[],
  next: readonly Item[],
): string[] {
  const before = new Map(old.map((item) => [item.id, item]));
  const after = new Map(next.map((item) => [item.id, item]));
  const lines: string[] = [];
  for (const item of next) {
    const previous = before.get(item.id);
    if (previous === undefined) {
      lines.push(`Added the ${noun} ${quote(item.label)} to ${place}`);
      continue;
    }
    if (previous.label !== item.label) {
      lines.push(`Renamed ${quote(previous.label)} to ${quote(item.label)} on ${place}`);
    }
    if (measureOf(previous) !== measureOf(item)) {
      lines.push(`Changed what ${quote(item.label)} counts on ${place}`);
    }
    if (presentationOf(previous) !== presentationOf(item)) {
      lines.push(`Changed how ${quote(item.label)} is shown on ${place}`);
    }
    const [was, now] = [linkOf(previous), linkOf(item)];
    if (canonicalize(was ?? null) !== canonicalize(now ?? null)) {
      lines.push(
        now === undefined
          ? `${quote(item.label)} on ${place} no longer links anywhere`
          : `${quote(item.label)} on ${place} now links to ${pageName(plan, now.page)}`,
      );
    }
  }
  for (const item of old) {
    if (!after.has(item.id)) lines.push(`Removed the ${noun} ${quote(item.label)} from ${place}`);
  }
  const kept = (items: readonly Item[], other: ReadonlyMap<string, Item>): string[] =>
    items.flatMap((item) => (other.has(item.id) ? [item.id] : []));
  if (kept(old, after).join() !== kept(next, before).join()) {
    lines.push(`Reordered the ${noun}s on ${place}`);
  }
  return lines.length > 0 ? lines : [`Kept the ${noun}s on ${place} as they were`];
}

/** Lines of `setSummaryTiles` / `setSummaryGroups`. */
export function summaryLines(
  before: FeaturePlan,
  after: FeaturePlan,
  op: SetSummaryTilesOp | SetSummaryGroupsOp,
): string[] {
  const old = summaryIn(before, op.page, op.view);
  const place = quote(placeName(after, op.page, op.view));
  return op.op === 'setSummaryTiles'
    ? itemLines(after, 'tile', place, old?.tiles ?? [], op.tiles)
    : itemLines(after, 'breakdown', place, old?.groups ?? [], op.groups);
}

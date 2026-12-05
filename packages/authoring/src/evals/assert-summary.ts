/**
 * Eval assertions on summaries (ADR-0036): that some summary view counts or adds up what the
 * request asked for, and where a tile ended up. Structure only, never wording beyond a label
 * fragment.
 */

import type { FeaturePlan, SummaryView } from '@eachform/protocol';

import { allViews, collectionOf, isSummaryView, pageOf, viewOf } from '../ops/access.ts';

/** What some summary view of the plan must have (every given member). */
export interface SummaryMatch {
  readonly page?: string;
  /** A collection name, or `new`: one the base does not have. */
  readonly collection?: string;
  /** At least this many tiles. */
  readonly tiles?: number;
  /** Some tile or group counts only records whose field `where` equals a literal. */
  readonly whereField?: string;
  /** Some tile or group adds up a field (`any`: whichever). */
  readonly sum?: string;
  /** Some tile or group is shown as money. */
  readonly money?: boolean;
  /** Some group is by this field. */
  readonly groupBy?: string;
  /** Some tile links to this page. */
  readonly linkTo?: string;
  /** The summary is the page's first view. */
  readonly first?: boolean;
}

export type SummaryAssertion =
  | { readonly kind: 'summary'; readonly match: SummaryMatch }
  | {
      readonly kind: 'summaryTile';
      readonly page: string;
      readonly view: string;
      /** Its position (0-based; -1: last). */
      readonly index: number;
      readonly labelIncludes: string;
    };

const has = (text: string | undefined, part: string): boolean =>
  text !== undefined && text.toLowerCase().includes(part.toLowerCase());

function matches(
  view: SummaryView,
  index: number,
  match: SummaryMatch,
  before: FeaturePlan,
): boolean {
  const items = [...(view.tiles ?? []), ...(view.groups ?? [])];
  if (match.collection === 'new') {
    if (collectionOf(before, view.collection) !== undefined) return false;
  } else if (match.collection !== undefined && view.collection !== match.collection) {
    return false;
  }
  if (match.tiles !== undefined && (view.tiles?.length ?? 0) < match.tiles) return false;
  if (match.first === true && index !== 0) return false;
  if (
    match.whereField !== undefined &&
    !(view.tiles ?? []).some((tile) => tile.where?.[match.whereField ?? ''] !== undefined)
  ) {
    return false;
  }
  if (
    match.sum !== undefined &&
    !items.some((item) => item.op === 'sum' && (match.sum === 'any' || item.field === match.sum))
  ) {
    return false;
  }
  if (match.money === true && !items.some((item) => item.format === 'money')) return false;
  if (match.groupBy !== undefined && !(view.groups ?? []).some((g) => g.by === match.groupBy)) {
    return false;
  }
  return !(
    match.linkTo !== undefined && !(view.tiles ?? []).some((t) => t.link?.page === match.linkTo)
  );
}

/** Why a summary assertion does not hold on `after`, or `undefined` when it does. */
export function failedSummaryAssertion(
  assertion: SummaryAssertion,
  before: FeaturePlan,
  after: FeaturePlan,
): string | undefined {
  if (assertion.kind === 'summary') {
    const summaries = allViews(after).filter(
      (located) =>
        isSummaryView(located.view) &&
        (assertion.match.page === undefined || located.pageId === assertion.match.page),
    );
    const found = summaries.some(
      ({ view, index }) => isSummaryView(view) && matches(view, index, assertion.match, before),
    );
    return found
      ? undefined
      : `no summary matches ${JSON.stringify(assertion.match)} (${summaries.length} summaries)`;
  }
  const page = pageOf(after, assertion.page);
  const view = page === undefined ? undefined : viewOf(page, assertion.view)?.view;
  if (view === undefined || !isSummaryView(view)) return `${assertion.view} is not a summary`;
  const tiles = view.tiles ?? [];
  const tile = assertion.index < 0 ? tiles.at(assertion.index) : tiles[assertion.index];
  return has(tile?.label, assertion.labelIncludes)
    ? undefined
    : `tile ${assertion.index} is “${tile?.label ?? '(none)'}”, not “${assertion.labelIncludes}”`;
}

/**
 * Reading a plan by stable IDs: pages, views, collections, fields and the view entries that show
 * a record field. Every lookup by an ID that came from an operation uses `Object.hasOwn`, so an ID
 * such as `constructor` never reaches `Object.prototype`.
 */

import type {
  BoardView,
  CollectionView,
  DisplayField,
  EditField,
  FeaturePlan,
  FieldSchema,
  InputField,
  PlanCollection,
  PlanLink,
  PlanPage,
  PlanView,
  SummaryView,
} from '@eachform/protocol';

import type { ViewField } from './types.ts';

/** The view id a page's single `view` is addressed by (its lowered data key and form id). */
export const SINGLE_VIEW_ID = 'view';

/** `record[key]` when it is an own member. */
export function own<T>(
  record: Readonly<Record<string, T | undefined>> | undefined,
  key: string,
): T | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

export function pageOf(plan: FeaturePlan, id: string): PlanPage | undefined {
  return own(plan.pages, id);
}

export function collectionOf(plan: FeaturePlan, name: string): PlanCollection | undefined {
  return own(plan.collections, name);
}

export function fieldSchemaOf(collection: PlanCollection, field: string): FieldSchema | undefined {
  return own(collection.record.properties, field);
}

/** A page's views in order (its single `view` too). */
export function viewsOf(page: PlanPage): readonly PlanView[] {
  return page.views ?? (page.view === undefined ? [] : [page.view]);
}

/** The id a view of a page is addressed by. */
export function viewIdOf(page: PlanPage, view: PlanView, index: number): string {
  if (page.views === undefined) return SINGLE_VIEW_ID;
  return view.id ?? `view${index}`;
}

/** One view of a page by id, with its index. */
export function viewOf(
  page: PlanPage,
  id: string,
): { readonly view: PlanView; readonly index: number } | undefined {
  const views = viewsOf(page);
  const index = views.findIndex((view, i) => viewIdOf(page, view, i) === id);
  const view = views[index];
  return view === undefined ? undefined : { view, index };
}

/** A view that lists, shows or edits records (not a summary or a board). */
export function isCollectionView(view: PlanView): view is CollectionView {
  return Object.hasOwn(view, 'collection') && view.kind !== 'summary' && view.kind !== 'board';
}

/** A view of records in columns by a choice field (ADR-0038). */
export function isBoardView(view: PlanView): view is BoardView {
  return view.kind === 'board';
}

/** A view of numbers over a collection (ADR-0036). */
export function isSummaryView(view: PlanView): view is SummaryView {
  return view.kind === 'summary';
}

/** The collection a collection, summary or board view is over. */
export function viewCollection(view: PlanView): string | undefined {
  return isCollectionView(view) || isSummaryView(view) || isBoardView(view)
    ? view.collection
    : undefined;
}

export function isDisplayField(field: ViewField): field is DisplayField {
  return Object.hasOwn(field, 'value');
}

export function isEditField(field: ViewField): field is EditField {
  return Object.hasOwn(field, 'field');
}

export function isInputField(field: ViewField): field is InputField {
  return Object.hasOwn(field, 'input');
}

/** The record field a collection view entry shows or edits, if it is one. */
export function recordFieldOf(entry: ViewField): string | undefined {
  if (isEditField(entry)) return entry.field;
  if (isDisplayField(entry) && !('compute' in entry.value)) return entry.value.field;
  return undefined;
}

/**
 * What identifies a view entry within its view: the record or output field, the action input,
 * the system field, the route-context field or the literal it shows.
 */
export function entryKey(entry: ViewField): string {
  if (isEditField(entry)) return `field:${entry.field}`;
  if (isInputField(entry)) return `input:${entry.input}`;
  const value = entry.value;
  // A computed value (ADR-0037) is identified by its label.
  if ('compute' in value) return `computed:${entry.label}`;
  if (value.field !== undefined) return `field:${value.field}`;
  if (value.record !== undefined) return `record:${value.record}`;
  if (value.context !== undefined) return `context:${value.context}`;
  return `const:${JSON.stringify(value.const ?? null)}`;
}

/** A view of a plan with where it is. */
export interface LocatedView {
  readonly pageId: string;
  readonly page: PlanPage;
  readonly viewId: string;
  readonly view: PlanView;
  readonly index: number;
}

/** Every view of the plan, in page order then view order. */
export function allViews(plan: FeaturePlan): LocatedView[] {
  const out: LocatedView[] = [];
  for (const [pageId, page] of Object.entries(plan.pages)) {
    if (page === undefined) continue;
    viewsOf(page).forEach((view, index) => {
      out.push({ pageId, page, viewId: viewIdOf(page, view, index), view, index });
    });
  }
  return out;
}

/** A located view that lists, shows or edits records. */
export type LocatedCollectionView = LocatedView & { readonly view: CollectionView };

/** A located summary view. */
export type LocatedSummaryView = LocatedView & { readonly view: SummaryView };

/** A located board view. */
export type LocatedBoardView = LocatedView & { readonly view: BoardView };

/** Record views over `collection` (not summaries), in plan order. */
export function viewsOver(plan: FeaturePlan, collection: string): LocatedCollectionView[] {
  return allViews(plan).filter(
    (located): located is LocatedCollectionView =>
      isCollectionView(located.view) && located.view.collection === collection,
  );
}

/** Summary views (over `collection`, if given), in plan order. */
export function summariesOver(plan: FeaturePlan, collection?: string): LocatedSummaryView[] {
  return allViews(plan).filter(
    (located): located is LocatedSummaryView =>
      isSummaryView(located.view) &&
      (collection === undefined || located.view.collection === collection),
  );
}

/** Board views (over `collection`, if given), in plan order. */
export function boardsOver(plan: FeaturePlan, collection?: string): LocatedBoardView[] {
  return allViews(plan).filter(
    (located): located is LocatedBoardView =>
      isBoardView(located.view) &&
      (collection === undefined || located.view.collection === collection),
  );
}

/** Views showing records' fields over `collection`: record views and boards, in plan order. */
export function fieldViewsOver(
  plan: FeaturePlan,
  collection: string,
): (LocatedCollectionView | LocatedBoardView)[] {
  return allViews(plan).filter(
    (located): located is LocatedCollectionView | LocatedBoardView =>
      (isCollectionView(located.view) || isBoardView(located.view)) &&
      located.view.collection === collection,
  );
}

/** A view that has entries and links (every kind but `summary`). */
export type EntryView = Exclude<PlanView, SummaryView>;

/** A view's entries (none for a summary, which shows tiles and groups). */
export function entriesOf(view: PlanView): readonly ViewField[] {
  return isSummaryView(view) ? [] : view.fields;
}

/** A view's links (a summary's are on its tiles). */
export function linksOf(view: PlanView): readonly PlanLink[] {
  return isSummaryView(view) ? [] : (view.links ?? []);
}

/** A non-empty array type for a list the checker validates after the batch. */
export function asTuple<T>(items: T[]): [T, ...T[]] {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- an emptied list (e.g. a view's last field removed) is a schema problem the checker reports after the batch
  return items as [T, ...T[]];
}

/**
 * Applying the page, view and link operations to a working copy of a normalized plan (every page
 * has `views`). Same contract as `apply-collections.ts`: mutate in place, or return a failure.
 */

import type { FeaturePlan, PlanLink, PlanPage, PlanView } from '@eachform/protocol';

import {
  allViews,
  asTuple,
  isBoardView,
  isCollectionView,
  isSummaryView,
  pageOf,
  viewOf,
  viewsOf,
} from './access.ts';
import type { EntryView } from './access.ts';
import { choices, exists, failure, missing, missingPage, missingView } from './failures.ts';
import type { OpFailure } from './failures.ts';
import { normalizePage } from './normalize.ts';
import type {
  AddLinkOp,
  AddPageOp,
  AddViewOp,
  RemoveLinkOp,
  RemovePageOp,
  RemoveViewOp,
  SetAudienceOp,
  SetNavigationOp,
  SetPageTitleOp,
  SetViewFieldsOp,
  SetViewFilterOp,
  SetAfterSaveOp,
} from './types.ts';

type Result = OpFailure | undefined;

/** A page and one of its views by stable ID, or why not. */
export function locate(
  plan: FeaturePlan,
  pageId: string,
  viewId: string,
): { page: PlanPage; view: PlanView; index: number } | OpFailure {
  const page = pageOf(plan, pageId);
  if (page === undefined) return missingPage(plan, pageId);
  const found = viewOf(page, viewId);
  if (found === undefined) return missingView(pageId, page, viewId);
  return { page, ...found };
}

/** A view with entries and links: a summary is changed with setSummaryTiles / setSummaryGroups. */
export function locateEntries(
  plan: FeaturePlan,
  pageId: string,
  viewId: string,
): { page: PlanPage; view: EntryView; index: number } | OpFailure {
  const found = locate(plan, pageId, viewId);
  if (isFailure(found)) return found;
  const { view } = found;
  if (isSummaryView(view)) {
    return failure(
      'ops.summary.entries',
      `view \`${viewId}\` of page \`${pageId}\` is a summary: it shows tiles and groups, not fields or links`,
      'Change its tiles (labels, order, links) with setSummaryTiles and its breakdowns with setSummaryGroups.',
    );
  }
  return { ...found, view };
}

export const isFailure = (value: object): value is OpFailure => Object.hasOwn(value, 'code');

export function addPage(plan: FeaturePlan, op: AddPageOp): Result {
  if (pageOf(plan, op.page) !== undefined) {
    return exists(
      'page',
      `page \`${op.page}\` already exists`,
      'Choose another page id, or change the existing page with setPageTitle, addView or setViewFields.',
    );
  }
  plan.pages[op.page] = normalizePage(structuredClone(op.definition));
  return undefined;
}

export function removePage(plan: FeaturePlan, op: RemovePageOp): Result {
  if (pageOf(plan, op.page) === undefined) return missingPage(plan, op.page);
  delete plan.pages[op.page];
  // Links to the page go with it.
  for (const { view } of allViews(plan)) {
    if (isSummaryView(view)) {
      for (const tile of view.tiles ?? []) if (tile.link?.page === op.page) delete tile.link;
      continue;
    }
    if (view.links === undefined) continue;
    const kept = view.links.filter((link) => link.page !== op.page);
    if (kept.length === 0) delete view.links;
    else view.links = kept;
  }
  return undefined;
}

export function setPageTitle(plan: FeaturePlan, op: SetPageTitleOp): Result {
  const page = pageOf(plan, op.page);
  if (page === undefined) return missingPage(plan, op.page);
  page.title = op.title;
  return undefined;
}

export function setAudience(plan: FeaturePlan, op: SetAudienceOp): Result {
  const page = pageOf(plan, op.page);
  if (page === undefined) return missingPage(plan, op.page);
  if (op.roles === null) delete page.audience;
  else page.audience = { roles: asTuple([...op.roles]) };
  return undefined;
}

export function setNavigation(plan: FeaturePlan, op: SetNavigationOp): Result {
  const page = pageOf(plan, op.page);
  if (page === undefined) return missingPage(plan, op.page);
  if (op.navigation === null) delete page.navigation;
  else page.navigation = { ...op.navigation };
  return undefined;
}

/** The ids of a page's views. */
function viewIds(page: PlanPage): string[] {
  return viewsOf(page).map((view, index) => view.id ?? `view${index}`);
}

export function addView(plan: FeaturePlan, op: AddViewOp): Result {
  const page = pageOf(plan, op.page);
  if (page === undefined) return missingPage(plan, op.page);
  const id = op.view.id;
  if (id === undefined) {
    return failure(
      'ops.view.id',
      'a view added to a page needs an `id`',
      `Give the view an id (lower-case letters and digits) other than ${choices(viewIds(page))}.`,
    );
  }
  if (viewOf(page, id) !== undefined) {
    return exists(
      'view',
      `page \`${op.page}\` already has a view \`${id}\``,
      `Choose an id other than ${choices(viewIds(page))}.`,
    );
  }
  const views = [...viewsOf(page)];
  const position = op.before === undefined ? views.length : viewOf(page, op.before)?.index;
  if (position === undefined) {
    return missing(
      'view',
      `page \`${op.page}\` has no view \`${op.before ?? ''}\` to insert before`,
      `Use before with one of ${choices(viewIds(page))}, or leave it out to add the view last.`,
    );
  }
  views.splice(position, 0, structuredClone(op.view));
  delete page.view;
  page.views = asTuple(views);
  return undefined;
}

export function removeView(plan: FeaturePlan, op: RemoveViewOp): Result {
  const found = locate(plan, op.page, op.view);
  if (isFailure(found)) return found;
  const views = [...viewsOf(found.page)];
  if (views.length === 1) {
    return failure(
      'ops.view.last',
      `\`${op.view}\` is the only view of page \`${op.page}\``,
      'A page keeps at least one view; remove the page with removePage instead.',
    );
  }
  views.splice(found.index, 1);
  found.page.views = asTuple(views);
  return undefined;
}

export function setViewFields(plan: FeaturePlan, op: SetViewFieldsOp): Result {
  const found = locateEntries(plan, op.page, op.view);
  if (isFailure(found)) return found;
  // The checker refuses entries the view kind does not take (plan.field.kind).
  found.view.fields = asTuple(structuredClone([...op.fields]));
  return undefined;
}

export function setViewFilter(plan: FeaturePlan, op: SetViewFilterOp): Result {
  const found = locate(plan, op.page, op.view);
  if (isFailure(found)) return found;
  const { view } = found;
  if (isSummaryView(view) && (op.limit === undefined || op.limit === null)) {
    // A summary counts every record its filter matches: it has a filter and no limit.
    if (op.where === null) delete view.where;
    else view.where = structuredClone({ ...op.where });
    return undefined;
  }
  if (isBoardView(view) && (op.limit === undefined || op.limit === null)) {
    // A board shows what its filter matches, in its order; it has no limit of its own.
    if (op.where === null) delete view.where;
    else view.where = structuredClone({ ...op.where });
    if (op.sort === null) delete view.sort;
    else if (op.sort !== undefined) view.sort = { ...op.sort };
    return undefined;
  }
  if (!isCollectionView(view) || view.kind !== 'list') {
    return failure(
      'ops.view.kind',
      `view \`${op.view}\` of page \`${op.page}\` is not a list of records, so it has no ${isSummaryView(view) || isBoardView(view) ? 'limit' : 'filter'}`,
      'Filter only a collection view of kind `list`, `summary` or `board`; only a list has a limit.',
    );
  }
  if (op.where === null) delete view.where;
  else view.where = structuredClone({ ...op.where });
  if (op.limit === null) delete view.limit;
  else if (op.limit !== undefined) view.limit = op.limit;
  // The checker refuses a sort by a field the list cannot be ordered by (plan.sort.field).
  if (op.sort === null) delete view.sort;
  else if (op.sort !== undefined) view.sort = { ...op.sort };
  return undefined;
}

/** Index of the view's link to page `to`, or why there is none (or several). */
function linkIndex(
  links: readonly PlanLink[],
  op: { readonly page: string; readonly view: string },
  to: string,
): number | OpFailure {
  const matches = links.flatMap((link, index) => (link.page === to ? [index] : []));
  const [first] = matches;
  if (first === undefined) {
    return missing(
      'link',
      `view \`${op.view}\` of page \`${op.page}\` has no link to page \`${to}\``,
      `Address a link by the page it opens: ${choices(links.map((link) => link.page))}.`,
    );
  }
  if (matches.length > 1) {
    return failure(
      'ops.link.ambiguous',
      `view \`${op.view}\` of page \`${op.page}\` has ${matches.length} links to page \`${to}\``,
      'Replace the whole view with removeView and addView to change these links.',
    );
  }
  return first;
}

export function addLink(plan: FeaturePlan, op: AddLinkOp): Result {
  const found = locateEntries(plan, op.page, op.view);
  if (isFailure(found)) return found;
  if (pageOf(plan, op.link.page) === undefined) return missingPage(plan, op.link.page);
  const links = [...(found.view.links ?? [])];
  if (links.some((link) => link.page === op.link.page)) {
    return exists(
      'link',
      `view \`${op.view}\` of page \`${op.page}\` already links to page \`${op.link.page}\``,
      'A view links to each page once; remove the existing link first with removeLink to change it.',
    );
  }
  let position = links.length;
  if (op.before !== undefined) {
    const index = linkIndex(links, op, op.before);
    if (typeof index !== 'number') return index;
    position = index;
  }
  links.splice(position, 0, structuredClone(op.link));
  found.view.links = links;
  return undefined;
}

export function removeLink(plan: FeaturePlan, op: RemoveLinkOp): Result {
  const found = locateEntries(plan, op.page, op.view);
  if (isFailure(found)) return found;
  const links = [...(found.view.links ?? [])];
  const index = linkIndex(links, op, op.to);
  if (typeof index !== 'number') return index;
  links.splice(index, 1);
  if (links.length === 0) delete found.view.links;
  else found.view.links = links;
  return undefined;
}

export function setAfterSave(plan: FeaturePlan, op: SetAfterSaveOp): Result {
  const found = locate(plan, op.page, op.view);
  if (isFailure(found)) return found;
  const { view } = found;
  if (!isCollectionView(view) || (view.kind !== 'edit' && view.kind !== 'create')) {
    return failure(
      'ops.view.kind',
      `view \`${op.view}\` of page \`${op.page}\` is not a form that saves a record`,
      'Set where a form goes after saving only on an `edit` or `create` view.',
    );
  }
  // The checker refuses a page or message the form cannot use (plan.after_save.*).
  if (op.afterSave === null) delete view.afterSave;
  else view.afterSave = op.afterSave === false ? false : { ...op.afterSave };
  return undefined;
}

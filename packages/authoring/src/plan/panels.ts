/**
 * Panels on host pages (Studio "Add something here"): a plan page whose `surface` names a host
 * slot instead of a page surface is a **panel** in that slot (the job page's sidebar), not a page
 * of its own. It lowers into the manifest's `ui` (one tree per slot) instead of `pages`, reads the
 * slot's context the way a page reads its route context, and lists the feature's records through
 * the slot's access classes. It has no route, so no navigation, no audience (the host page decides
 * who sees it) and nothing links to it; and it only shows: lists, resource views and summaries.
 * The feature's own pages hold its forms, and the panel links to them.
 */

import type { CapabilityCatalog, FeaturePlan, PlanLink, PlanView } from '@eachform/protocol';

import {
  bindingKind,
  isBoardView,
  isCollectionView,
  isResourceView,
  isSummaryView,
} from './binding.ts';

type PlanPage = NonNullable<FeaturePlan['pages'][string]>;

/** Whether `surface` names a host slot rather than a page surface (the page is a panel). */
export function isPanelSurface(catalog: CapabilityCatalog, surface: string): boolean {
  return (
    catalog.capabilities[`pageSurface:${surface}`] === undefined &&
    catalog.capabilities[`slot:${surface}`] !== undefined
  );
}

/** Whether a plan page is a panel in a host slot. */
export function isPanel(catalog: CapabilityCatalog, page: PlanPage): boolean {
  return isPanelSurface(catalog, page.surface);
}

/** The catalog id of a plan page's surface: a page surface, or the slot a panel goes in. */
export function surfaceCapabilityId(catalog: CapabilityCatalog, surface: string): string {
  return isPanelSurface(catalog, surface) ? `slot:${surface}` : `pageSurface:${surface}`;
}

/** Whether a panel may show `view`: lists and resource views, and summaries; nothing that writes. */
export function panelShows(view: PlanView): boolean {
  if (isSummaryView(view)) return true;
  if (isBoardView(view)) return false;
  if (isResourceView(view)) return true;
  return isCollectionView(view) && view.kind === 'list';
}

/** Whether a link binds nothing of the row it is on (only literals and the slot's context). */
function aboutTheRow(link: PlanLink): boolean {
  return Object.values(link.context ?? {}).some((binding) => {
    if (binding === undefined) return false;
    const kind = bindingKind(binding).kind;
    return kind === 'record' || kind === 'field';
  });
}

/**
 * A panel's list links that bind nothing of a row ("Add equipment" with the job's id) show once
 * under the panel, so a panel with no records yet still offers them; the rest stay on each row.
 * Returns the page with only its row links, and the lifted links in order.
 */
export function liftPanelLinks(page: PlanPage): {
  readonly page: PlanPage;
  readonly links: readonly PlanLink[];
} {
  const lifted: PlanLink[] = [];
  const keep = (view: PlanView): PlanView => {
    if (!isCollectionView(view) || view.kind !== 'list' || view.links === undefined) return view;
    lifted.push(...view.links.filter((link) => !aboutTheRow(link)));
    const rows = view.links.filter(aboutTheRow);
    const { links: _links, ...rest } = view;
    return rows.length > 0 ? { ...rest, links: rows } : rest;
  };
  const { view, views, ...base } = page;
  if (view !== undefined) return { page: { ...base, view: keep(view) }, links: lifted };
  if (views === undefined) return { page, links: lifted };
  const [first, ...others] = views;
  return { page: { ...base, views: [keep(first), ...others.map(keep)] }, links: lifted };
}

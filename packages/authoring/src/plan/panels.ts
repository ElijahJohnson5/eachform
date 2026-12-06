/**
 * Panels on host pages (Studio "Add something here"): a plan page whose `surface` names a host
 * slot instead of a page surface is a **panel** in that slot (the job page's sidebar), not a page
 * of its own. It lowers into the manifest's `ui` (one tree per slot) instead of `pages`, reads the
 * slot's context the way a page reads its route context, and lists the feature's records through
 * the slot's access classes. It has no route, so no navigation, no audience (the host page decides
 * who sees it) and nothing links to it; and it only shows: lists, resource views and summaries.
 * The feature's own pages hold its forms, and the panel links to them.
 */

import type { CapabilityCatalog, FeaturePlan, PlanView } from '@eachform/protocol';

import { isBoardView, isCollectionView, isResourceView, isSummaryView } from './binding.ts';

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

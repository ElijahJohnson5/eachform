/**
 * Plan normalization for operations (ADR-0029): every view gets an explicit stable id.
 *
 * FeaturePlanV1 already gives pages, collections, record fields, steps and enum values stable
 * IDs. The one element without one is a page's single `view`: it is the view whose lowered data
 * key and form id are `view`. Normalization rewrites `view: {…}` as `views: [{ id: "view", … }]`,
 * which lowers to exactly the same bundle (same data key, same form id, a single root node), so
 * existing plans and published revisions stay valid and their manifests do not change. Every
 * plan `applyOps` returns is normalized; normalizing is idempotent.
 */

import type { FeaturePlan, PlanPage } from '@eachform/protocol';

import { SINGLE_VIEW_ID } from './access.ts';

/** A page with its single `view` as `views: [{ id: "view", … }]` (a copy; other pages as is). */
export function normalizePage(page: PlanPage): PlanPage {
  if (page.view === undefined) return page;
  const { view, ...rest } = page;
  const { id: _replaced, ...members } = view;
  return { ...rest, views: [{ id: SINGLE_VIEW_ID, ...members }] };
}

/** A deep copy of `plan` with every page normalized. */
export function normalizePlan(plan: FeaturePlan): FeaturePlan {
  const copy = structuredClone(plan);
  for (const [id, page] of Object.entries(copy.pages)) {
    if (page !== undefined) copy.pages[id] = normalizePage(page);
  }
  return copy;
}

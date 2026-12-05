/**
 * The plan a blank tenant-owned feature starts from (experience plan §8.1): no pages, no
 * collections, no permissions. It is not a valid plan by itself (the checker refuses an empty
 * plan), so the first batch must add something.
 */

import type { FeaturePlan } from '@eachform/protocol';

/** A blank plan for feature `id`, pinned to the given catalog and contract digests. */
export function blankPlan(
  id: string,
  pins: { readonly catalog: string; readonly contract: string },
): FeaturePlan {
  return {
    planVersion: 1,
    feature: { id, version: '0.1.0' },
    pins: { catalog: pins.catalog, contract: pins.contract },
    permissions: [],
    pages: {},
  };
}

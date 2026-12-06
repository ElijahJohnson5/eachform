/**
 * Applying `replaceRegion` (ADR-0031): sets the feature's whole layout of one replaceable region
 * (its rows and its read-only views), or with `definition: null` drops it, so the region shows
 * the app's usual layout again. The checker (`check-regions.ts`) decides whether the layout fits
 * the region; here only a drop of a layout the draft does not have fails.
 */

import type { FeaturePlan } from '@eachform/protocol';

import { choices, missing } from './failures.ts';
import type { OpFailure } from './failures.ts';
import type { ReplaceRegionOp } from './types.ts';

export function replaceRegion(plan: FeaturePlan, op: ReplaceRegionOp): OpFailure | undefined {
  const regions = plan.regions ?? {};
  if (op.definition !== null) {
    plan.regions = { ...regions, [op.region]: structuredClone(op.definition) };
    return undefined;
  }
  if (!Object.hasOwn(regions, op.region)) {
    return missing(
      'region',
      `the draft does not rearrange \`${op.region}\``,
      `Address a region the draft rearranges: ${choices(Object.keys(regions))}.`,
    );
  }
  const { [op.region]: _dropped, ...rest } = regions;
  if (Object.keys(rest).length === 0) delete plan.regions;
  else plan.regions = rest;
  return undefined;
}

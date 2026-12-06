// Which features changed what is live between two looks at the organization's features: a
// version went live, was restored or turned off. Studio tells the host (useServerStateChange)
// so it can refresh what it renders itself, such as its navigation.

import type { FeatureState } from './types.ts';

/** What is live per feature: its artifact and state, or nothing. */
export function liveVersions(features: readonly FeatureState[]): ReadonlyMap<string, string> {
  return new Map(
    features.map((feature) => [
      feature.feature,
      feature.active === null ? '' : `${feature.active.artifactDigest} ${feature.active.state}`,
    ]),
  );
}

/** Features whose live version differs between `before` (none on the first look) and `after`. */
export function liveChanges(
  before: ReadonlyMap<string, string> | null,
  after: ReadonlyMap<string, string>,
): readonly string[] {
  if (before === null) return [];
  const changed = new Set<string>();
  for (const [feature, live] of after) {
    if ((before.get(feature) ?? '') !== live) changed.add(feature);
  }
  for (const [feature, live] of before) {
    if (live !== '' && !after.has(feature)) changed.add(feature);
  }
  return [...changed];
}

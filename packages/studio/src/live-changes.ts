// Which features changed what is live between two looks at the organization's features: a
// version went live, was restored, turned off or on (and the app caught up). Studio tells the
// host (useServerStateChange) so it can refresh what it renders itself, such as its navigation.

import type { FeatureState } from './types.ts';

/**
 * What is live per feature: its artifact and state, and where its newest publication is (a
 * version is switched on for the app only once that request is `active`, after the control plane
 * already names it), or nothing.
 */
export function liveVersions(features: readonly FeatureState[]): ReadonlyMap<string, string> {
  return new Map(
    features.map((feature) => {
      const { active } = feature;
      const [newest] = feature.requests;
      // Turned off or on (ADR-0042): changed once now, and again once the app runs it.
      const live =
        active === null
          ? ''
          : `${active.artifactDigest} ${active.state}${active.settled === false ? ' unsettled' : ''}`;
      return [
        feature.feature,
        newest === undefined ? live : `${live} ${newest.id} ${newest.state}`,
      ];
    }),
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

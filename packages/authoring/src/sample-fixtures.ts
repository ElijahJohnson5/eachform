/**
 * Sample fixtures for a new feature (ADR-0033) from the host's own committed fixtures, for when
 * the control plane supplies none (the provider has offered no template yet). The same rule as
 * the control plane's: sample people, page context and resource outputs, no records, so a tenant's
 * first feature can be previewed and built on a Studio with nothing on offer.
 */

import type { PreviewFixtureSample, PreviewFixtures } from './fixtures.ts';

/** The control plane's bounds for a new feature's samples (`studio_supply.rs`). */
const MAX_PAGE_CONTEXT = 8;
const MAX_SAMPLES = 8;

/** `feature`'s sample fixtures from `committed`, in order, or `undefined` without sample people. */
export function sampleFixtures(
  feature: string,
  committed: Iterable<PreviewFixtures>,
): PreviewFixtures | undefined {
  const pageContext: Record<string, unknown> = {};
  const resources: Record<string, unknown> = {};
  const samples: PreviewFixtureSample[] = [];
  for (const fixtures of committed) {
    for (const [key, value] of Object.entries(fixtures.pageContext)) {
      if (Object.keys(pageContext).length < MAX_PAGE_CONTEXT || key in pageContext) {
        pageContext[key] = value;
      }
    }
    Object.assign(resources, fixtures.resources);
    for (const sample of fixtures.samples) {
      if (samples.length < MAX_SAMPLES && !samples.some((known) => known.id === sample.id)) {
        samples.push(sample);
      }
    }
  }
  if (samples.length === 0) return undefined;
  return {
    fixtures: 1,
    feature,
    description: 'Sample people and page context for a new feature. It has no records yet.',
    pageContext,
    resources,
    records: {},
    samples,
  };
}

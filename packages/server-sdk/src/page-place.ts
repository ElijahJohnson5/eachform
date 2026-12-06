/**
 * A page's place among its feature's pages (ADR-0039) as the runtime resolved it: the pages above
 * it (`trail`, for breadcrumbs) and the parent of each of its feature's pages on the surface
 * (`parents`, to build their paths). Passed to the browser unchanged; absent members stay absent
 * so a page without parents serves exactly as before.
 */

import type { PageResolution } from '@eachform/protocol';

type ResolvedPage = NonNullable<PageResolution['page']>;

/** The `trail` and `parents` of a resolved page, each only when present. */
export type PagePlace = Pick<ResolvedPage, 'trail' | 'parents'>;

export function placeOf(page: ResolvedPage): PagePlace {
  return {
    ...(page.trail === undefined ? {} : { trail: page.trail }),
    ...(page.parents === undefined ? {} : { parents: page.parents }),
  };
}

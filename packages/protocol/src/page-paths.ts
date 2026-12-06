// Page paths (ADR-0039): a page's URL path is the slugs of its parents and itself, top first,
// e.g. `equipment/equipment-checkout`. Hosts build links with `pagePath`, and parse and check a
// requested path with `parsePagePath` before resolving its last slug.

import { MAX_PAGE_DEPTH } from './semantic-pages.ts';

export { MAX_PAGE_DEPTH, messageFields } from './semantic-pages.ts';

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_SLUG_LENGTH = 64;

/** Whether `segment` is a page slug (lower-case words joined by single hyphens, at most 64). */
export function isPageSlug(segment: unknown): segment is string {
  return typeof segment === 'string' && segment.length <= MAX_SLUG_LENGTH && SLUG.test(segment);
}

/**
 * The path of page `slug`: its parents' slugs, top first, then its own. `parents` maps a slug to
 * its parent's slug (a resolved page's `parents`); a page without an entry is a top page. Stops
 * at {@link MAX_PAGE_DEPTH} pages, so a malformed map cannot loop.
 */
export function pagePath(
  slug: string,
  parents?: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const path = [slug];
  let up = parents && Object.hasOwn(parents, slug) ? parents[slug] : undefined;
  while (up !== undefined && path.length < MAX_PAGE_DEPTH) {
    path.unshift(up);
    up = parents && Object.hasOwn(parents, up) ? parents[up] : undefined;
  }
  return path;
}

/**
 * The segments of a requested page path, or `undefined` when it cannot name a page: a string is
 * split on `/` (no leading, trailing or doubled slash); every segment must be a page slug (so no
 * empty segment, no `.` or `..`, no encoded or decoded slash, no upper case) and there are 1 to
 * {@link MAX_PAGE_DEPTH} of them, each once.
 */
export function parsePagePath(path: string | readonly string[]): readonly string[] | undefined {
  const segments: readonly unknown[] = typeof path === 'string' ? path.split('/') : path;
  if (!Array.isArray(segments)) return undefined;
  if (segments.length === 0 || segments.length > MAX_PAGE_DEPTH) return undefined;
  if (!segments.every(isPageSlug)) return undefined;
  if (new Set(segments).size !== segments.length) return undefined;
  return segments;
}

/** Whether two paths are the same segments in the same order. */
export function samePagePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((segment, index) => segment === b[index]);
}

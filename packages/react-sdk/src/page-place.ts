// A draft page's place among its draft's pages (ADR-0039), computed in the browser the way the
// runtime computes a published page's: the pages above it (with the route-context fields each
// reads) and the parent of every page that has one.

import type { PageTrail } from '@eachform/protocol';
import { MAX_PAGE_DEPTH } from '@eachform/protocol/pages';

/** One page of a draft: its slug, title, parent's slug and tree. */
export interface PlacedPage {
  readonly slug: string;
  readonly title: string;
  /** The parent page's slug, for a page under another. */
  readonly parent?: string;
  /** The page's UI tree, for the route-context fields a breadcrumb to it carries. */
  readonly tree?: unknown;
}

export interface PagePlace {
  readonly trail?: PageTrail;
  readonly parents?: Readonly<Record<string, string>>;
}

/** The route-context fields a tree reads: the first segment after `slot.` of every binding. */
export function contextReads(tree: unknown): string[] {
  const out = new Set<string>();
  const walk = (value: unknown, depth: number): void => {
    if (depth > 64 || typeof value !== 'object' || value === null) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    const bind: unknown = Reflect.get(value, 'bind');
    if (typeof bind === 'string' && bind.startsWith('slot.')) {
      const key = bind.slice('slot.'.length).split('.')[0];
      if (key) out.add(key);
    }
    for (const child of Object.values(value)) walk(child, depth + 1);
  };
  walk(tree, 0);
  return [...out].toSorted().slice(0, 8);
}

/** The place of page `slug` among `pages`. */
export function pagePlace(pages: readonly PlacedPage[], slug: string): PagePlace {
  const bySlug = new Map(pages.map((page) => [page.slug, page]));
  const trail: { slug: string; title: string; context?: [string, ...string[]] }[] = [];
  let up = bySlug.get(slug)?.parent;
  while (up !== undefined && trail.length < MAX_PAGE_DEPTH - 1) {
    const above = bySlug.get(up);
    if (above === undefined) break;
    const [first, ...rest] = contextReads(above.tree);
    trail.unshift({
      slug: above.slug,
      title: above.title,
      ...(first === undefined ? {} : { context: [first, ...rest] }),
    });
    up = above.parent;
  }
  const parents: Record<string, string> = {};
  for (const page of pages) if (page.parent !== undefined) parents[page.slug] = page.parent;
  const [top, ...below] = trail;
  return {
    ...(top === undefined ? {} : { trail: [top, ...below] }),
    ...(Object.keys(parents).length === 0 ? {} : { parents }),
  };
}

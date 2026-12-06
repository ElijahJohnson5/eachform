'use client';

// Child pages in Studio's previews (ADR-0039): a draft's pages with their parents by slug (the
// preview package names parents by page id), the URL of a draft page on the host's route
// (`draftPagePath` with `{path}` or `{slug}`), and the breadcrumbs the preview canvas draws (its
// links move the preview, never away from Studio).

import { pagePlace } from '@eachform/react';
import type { JsonObject, PlacedPage } from '@eachform/react';
import type { PreviewPageSpec } from '@eachform/react/preview';
import type { ReactNode } from 'react';

/** The draft's pages with their parents by slug, for `pagePlace` and the draft override. */
export function placedPages(
  pages: readonly (PreviewPageSpec & { readonly slot?: string | null })[],
): PlacedPage[] {
  const slugs = new Map(pages.map((page) => [page.id, page.slug]));
  return pages
    .filter((page) => !page.slot)
    .map((page) => {
      const parent =
        page.parent === undefined || page.parent === null ? undefined : slugs.get(page.parent);
      const placed: PlacedPage = { slug: page.slug, title: page.title, tree: page.tree };
      return parent === undefined ? placed : Object.assign(placed, { parent });
    });
}

/** The page's path: its parents' slugs, top first, then its own. */
export function placedPath(pages: readonly PlacedPage[], slug: string): string[] {
  const trail = pagePlace(pages, slug).trail ?? [];
  return [...trail.map((item) => item.slug), slug];
}

/**
 * Where a draft page opens on the host's own route: `pattern` with `{path}` (the page's path,
 * each segment encoded) or `{slug}`.
 */
export function draftPageUrl(pattern: string, path: readonly string[]): string {
  const encoded = path.map(encodeURIComponent);
  return pattern.replace('{path}', encoded.join('/')).replace('{slug}', encoded.at(-1) ?? '');
}

/** The scalar route-context values of `context` named in `fields`. */
function carried(context: JsonObject, fields: readonly string[] | undefined): JsonObject {
  return Object.fromEntries(
    (fields ?? []).flatMap((field) => {
      const value = context[field];
      return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
        ? [[field, value]]
        : [];
    }),
  );
}

/** The canvas's breadcrumbs: buttons that move the preview to a page above this one. */
export function PreviewBreadcrumbs({
  pages,
  slug,
  title,
  context,
  go,
}: {
  readonly pages: readonly PlacedPage[];
  readonly slug: string;
  readonly title: string;
  readonly context: JsonObject;
  readonly go: (to: { slug: string; context: JsonObject }) => void;
}): ReactNode {
  const trail = pagePlace(pages, slug).trail ?? [];
  if (trail.length === 0) return null;
  return (
    <nav aria-label="Breadcrumb" className="ef-breadcrumbs">
      <ol>
        {trail.map((item) => (
          <li key={item.slug}>
            <button
              type="button"
              className="ef-breadcrumbs__link"
              onClick={() => go({ slug: item.slug, context: carried(context, item.context) })}
            >
              {item.title}
            </button>
          </li>
        ))}
        <li>
          <span aria-current="page">{title}</span>
        </li>
      </ol>
    </nav>
  );
}

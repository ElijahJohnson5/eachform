'use client';

/**
 * Breadcrumbs of a feature page (ADR-0039): the pages above it, then the page itself, through
 * the host's `Breadcrumbs` component. The host places them above the page title, where its own
 * pages have theirs; a top page has none. Each link carries, from the current page's route
 * context, only the fields its page reads.
 */

import type { PageTrail } from '@eachform/protocol';
import type { ReactNode } from 'react';

import type { HostComponents } from './component-props.ts';
import { defaultComponents } from './components.tsx';
import type { BreadcrumbItem } from './page-props.ts';
import { usePageHref } from './page-routes.tsx';
import type { LinkContext } from './page-routes.tsx';
import type { JsonObject } from './protocol.ts';

export interface EachformBreadcrumbsProps {
  /** The page as resolved (`resolvePage`): its title and the pages above it. */
  readonly page: { readonly title: string; readonly trail?: PageTrail };
  /** The route context the page was resolved with. */
  readonly pageContext?: JsonObject;
  /** The host's `Breadcrumbs` (from a `'use client'` module when rendered by a server component). */
  readonly components?: Partial<HostComponents>;
}

/** The scalar values of `context` for `fields`. */
function carried(context: JsonObject, fields: readonly string[] | undefined): LinkContext {
  const out: Record<string, string | number | boolean> = {};
  for (const field of fields ?? []) {
    const value = Object.hasOwn(context, field) ? context[field] : undefined;
    if (typeof value === 'string' || typeof value === 'boolean') out[field] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) out[field] = value;
  }
  return out;
}

/** The trail as breadcrumb items, top first, the current page last. */
export function breadcrumbItems(
  page: EachformBreadcrumbsProps['page'],
  pageContext: JsonObject,
  href: ((path: readonly string[], context: LinkContext) => string) | undefined,
): BreadcrumbItem[] {
  const trail = page.trail ?? [];
  const items: BreadcrumbItem[] = [];
  for (const [index, item] of trail.entries()) {
    const path = trail.slice(0, index + 1).map((above) => above.slug);
    items.push(
      href === undefined
        ? { label: item.title, current: false }
        : {
            label: item.title,
            current: false,
            href: href(path, carried(pageContext, item.context)),
          },
    );
  }
  items.push({ label: page.title, current: true });
  return items;
}

const NO_CONTEXT: JsonObject = {};

export function EachformBreadcrumbs({
  page,
  pageContext = NO_CONTEXT,
  components,
}: EachformBreadcrumbsProps): ReactNode {
  const href = usePageHref();
  if (page.trail === undefined || page.trail.length === 0) return null;
  const Breadcrumbs = components?.Breadcrumbs ?? defaultComponents.Breadcrumbs;
  return <Breadcrumbs items={breadcrumbItems(page, pageContext, href)} />;
}

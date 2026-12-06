'use client';

/**
 * Page routes (ADR-0039): how a feature page's links, breadcrumbs and after-save returns become
 * the host's URLs. A page's path is its parents' slugs, top first, then its own
 * (`equipment/equipment-checkout`); the host turns a path and a route context into a URL once,
 * with {@link EachformPageRoutes} `href`, and opens one after a save with `navigate` (its
 * client-side router). Without the provider, links get no `href` (the host's `Link` builds the
 * URL from `slug`, as before) and a save stays on its form.
 */

import { pagePath } from '@eachform/protocol/pages';
import { createContext, use, useMemo } from 'react';
import type { ComponentType, ReactNode } from 'react';

import type { LinkProps } from './component-props.ts';

/** A route context as a link carries it: scalar values only. */
export type LinkContext = Readonly<Record<string, string | number | boolean>>;

/** A page to open: its slug, its whole path and its route context. */
export interface PageRoute {
  readonly slug: string;
  /** Its parents' slugs, top first, then `slug`. */
  readonly path: readonly string[];
  readonly context: LinkContext;
}

/** The host's URL of a feature page. Encode every segment and value; never use one as a URL. */
export type PageHref = (path: readonly string[], context: LinkContext) => string;

/** Opens a page in the host (e.g. Next.js `router.push(href)`). */
export type PageNavigate = (href: string, route: PageRoute) => void;

interface Routes {
  readonly href: PageHref;
  readonly navigate: PageNavigate | undefined;
}

const RoutesContext = createContext<Routes | null>(null);

/** The parent slug of each page of the current feature that has one (a page's `parents`). */
const ParentsContext = createContext<Readonly<Record<string, string | undefined>> | undefined>(
  undefined,
);

export interface EachformPageRoutesProps {
  /** The URL of a feature page: `(['equipment', 'equipment-checkout'], { jobId })`. */
  readonly href: PageHref;
  /**
   * Opens a page client-side after a form saved (ADR-0039). Default: the browser loads `href`.
   * Pass the host router's push so the page changes without a reload.
   */
  readonly navigate?: PageNavigate;
  readonly children: ReactNode;
}

/**
 * Tells feature pages under it how to build page URLs and open pages. Put it once around the
 * host's pages (a `'use client'` module), e.g. in the layout.
 */
export function EachformPageRoutes({
  href,
  navigate,
  children,
}: EachformPageRoutesProps): ReactNode {
  const value = useMemo(() => ({ href, navigate }), [href, navigate]);
  return <RoutesContext value={value}>{children}</RoutesContext>;
}

/** The parents of the page being rendered, for the paths of its links. */
export function PageParents({
  parents,
  children,
}: {
  readonly parents: Readonly<Record<string, string | undefined>> | undefined;
  readonly children: ReactNode;
}): ReactNode {
  return <ParentsContext value={parents}>{children}</ParentsContext>;
}

/** The path of page `slug` and, under {@link EachformPageRoutes}, its URL. */
export function usePageRoute(
  slug: string,
  context: LinkContext,
): { readonly path: readonly string[]; readonly href: string | undefined } {
  const routes = use(RoutesContext);
  const parents = use(ParentsContext);
  const path = pagePath(slug, parents);
  return { path, href: routes?.href(path, context) };
}

/**
 * The routes of the nearest {@link EachformPageRoutes}, or `null`: for a wrapper that adds to
 * them (Studio's draft pages keep their preview parameter in every URL).
 */
export function usePageRoutes(): {
  readonly href: PageHref;
  readonly navigate: PageNavigate | undefined;
} | null {
  return use(RoutesContext);
}

/** The host's URL builder, if any (breadcrumbs of a page). */
export function usePageHref(): PageHref | undefined {
  return use(RoutesContext)?.href;
}

/** The host's `Link` for a page of the current feature, with its path and URL (ADR-0039). */
export function PageLink({
  Link,
  slug,
  context,
  children,
}: {
  readonly Link: ComponentType<LinkProps>;
  readonly slug: string;
  readonly context: LinkContext;
  readonly children: string;
}): ReactNode {
  const { path, href } = usePageRoute(slug, context);
  return (
    <Link slug={slug} path={path} context={context} {...(href === undefined ? {} : { href })}>
      {children}
    </Link>
  );
}

/**
 * Opens a page of the current feature, or `undefined` when the host gave no routes (the caller
 * then stays where it is).
 */
export function usePageNavigate(): ((slug: string, context: LinkContext) => void) | undefined {
  const routes = use(RoutesContext);
  const parents = use(ParentsContext);
  if (routes === null) return undefined;
  return (slug, context) => {
    const path = pagePath(slug, parents);
    const href = routes.href(path, context);
    const route = { slug, path, context };
    if (routes.navigate) routes.navigate(href, route);
    else window.location.assign(href);
  };
}

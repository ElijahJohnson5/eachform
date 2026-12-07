import { EachformPageRoutes, EachformProvider, FeatureSlot } from '@eachform/react';
import type { JsonObject, LinkContext, PageNavigate } from '@eachform/react';
import { router, usePage } from '@inertiajs/react';
import { useCallback } from 'react';
import type { ReactNode } from 'react';

import { consoleComponents } from '@/components/eachform/console-components.tsx';
import type { SharedProps } from '@/types/index.ts';

/** The Console URL of a feature page: `/orgs/<org>/custom/<path>?<route context>`. */
export function customPageHref(
  base: string,
  path: readonly string[],
  context: LinkContext = {},
): string {
  const query = new URLSearchParams(
    Object.entries(context).map(([key, value]) => [key, String(value)]),
  ).toString();
  const url = `${base}/${path.map(encodeURIComponent).join('/')}`;
  return query === '' ? url : `${url}?${query}`;
}

const navigate: PageNavigate = (href) => router.visit(href);

/**
 * The Console's own features, on an organization's pages (DF-7): one provider for the page,
 * posting to the organization's slot route, and the URLs of its feature pages (links, trails
 * and the page a saved form opens, through Inertia). Only there while the server shares the
 * endpoints, that is while Console features are on and the user belongs to the organization;
 * otherwise the page renders exactly as it does without Eachform.
 */
export function ConsoleEachform({ children }: { children: ReactNode }) {
  const shared = usePage<SharedProps>().props.eachform;
  const base = shared?.pageBase;
  const href = useCallback(
    (path: readonly string[], context: LinkContext) => customPageHref(base ?? '', path, context),
    [base],
  );
  if (shared === undefined || shared === null) return children;
  return (
    <EachformProvider endpoint={shared.slotEndpoint} components={consoleComponents}>
      <EachformPageRoutes href={href} navigate={navigate}>
        {children}
      </EachformPageRoutes>
    </EachformProvider>
  );
}

/**
 * One slot of the Console, filled by the organization's installed features. Its default is
 * nothing: with features off, the runtime down or no feature installed, the page is unchanged.
 */
export function ConsoleSlot({
  name,
  context,
  className,
}: {
  name: string;
  context: JsonObject;
  className?: string;
}) {
  const shared = usePage<SharedProps>().props.eachform;
  if (shared === undefined || shared === null) return null;
  return (
    <div data-testid={`slot-${name}`} className={className ?? 'grid gap-4 empty:hidden'}>
      <FeatureSlot name={name} context={context} />
    </div>
  );
}

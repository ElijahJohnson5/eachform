import { EachformPage, breadcrumbItems } from '@eachform/react';
import type { EachformPageData, JsonObject } from '@eachform/react';
import { usePage } from '@inertiajs/react';

import { PageHeader } from '@/components/common.tsx';
import { consoleComponents } from '@/components/eachform/console-components.tsx';
import { customPageHref } from '@/components/eachform/console-slot.tsx';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert.tsx';
import { AppLayout } from '@/layouts/app-layout.tsx';
import type { Crumb } from '@/layouts/app-layout.tsx';
import type { OrgContext, SharedProps } from '@/types/index.ts';

interface Props {
  org: OrgContext;
  surface: string;
  /** `null` when the runtime could not answer: then `diagnosticId` says which request. */
  page: EachformPageData | null;
  path: string[];
  pageContext: JsonObject;
  diagnosticId: string | null;
}

/**
 * A feature page of the organization (`custom.page`): whatever page a feature installed at this
 * path, drawn with the Console's own components. The server resolved it for this member, so
 * everything here is theirs to see; its forms submit through the page route, which resolves the
 * page again before anything is written.
 */
export default function Show({ org, surface, page, pageContext, diagnosticId }: Props) {
  const shared = usePage<SharedProps>().props.eachform;
  const base = shared?.pageBase ?? `/orgs/${encodeURIComponent(org.slug)}/custom`;

  if (page === null) {
    return (
      <AppLayout org={org} title="Page unavailable" crumbs={[{ label: 'Page unavailable' }]}>
        <Alert variant="warning" className="max-w-2xl">
          <AlertTitle>This page cannot be shown right now</AlertTitle>
          <AlertDescription>
            The service that runs your organization’s features did not answer. Reload in a moment;
            if it keeps happening, give support the diagnostic id{' '}
            <code className="font-mono text-xs text-ink">{diagnosticId}</code>.
          </AlertDescription>
        </Alert>
      </AppLayout>
    );
  }

  const crumbs: Crumb[] = breadcrumbItems(page, pageContext, (path, context) =>
    customPageHref(base, path, context),
  ).map((item) =>
    item.current || item.href === undefined
      ? { label: item.label }
      : { label: item.label, href: item.href },
  );

  return (
    <AppLayout org={org} title={page.title} crumbs={crumbs}>
      <PageHeader title={page.title} />
      <div data-testid="custom-page" className="grid max-w-4xl gap-6">
        <EachformPage
          page={page}
          pageContext={pageContext}
          surface={surface}
          components={consoleComponents}
          {...(shared === undefined || shared === null
            ? {}
            : { submitEndpoint: shared.pageSubmitEndpoint, pageEndpoint: shared.pageEndpoint })}
        />
      </div>
    </AppLayout>
  );
}

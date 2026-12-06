import { EachformBreadcrumbs, EachformPage } from '@eachform/react';
import { DRAFT_PREVIEW_PARAM, StudioDraftPage, StudioLauncher } from '@eachform/studio';
import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';

import { requireActor } from '../../../../src/server/auth/current-actor.ts';
import { eachform, trustedContextFor } from '../../../../src/server/eachform.ts';
import { studioOptionsFor } from '../../../../src/server/studio-options.ts';
import { customPageHref } from '../../../../src/ui/custom-page-href.ts';
import { fieldOpsComponents } from '../../../../src/ui/eachform-components.tsx';
import { fieldOpsEntityHref } from '../../../../src/ui/eachform-kind-components.tsx';

// Every feature page lives here (`custom.page` surface): the app has no code per feature. The
// SDK asks the runtime which page this organization has at the path (ADR-0039: a child page
// under its parent's, /custom/equipment/equipment-checkout), checks it against our own rule for
// feature pages and the page's audience, and resolves its data with our resource resolvers.
// Record forms on a page submit to /api/eachform/page-submit, which re-resolves the page the
// same way. Anything this user may not open, and any path that is not the page's own, is our
// ordinary 404; an old flat URL of a page that now has a parent redirects to its path.
//
// `?eachform-preview=<conversation>` shows a Studio draft's page instead (E4), even one not
// published yet, to an administrator (who may use Studio): the browser reads it through the
// Studio relay, which checks again that the caller is an admin of this organization. Anyone else
// gets the same 404 as for a page that does not exist; nothing about the draft is rendered here.

interface CustomPageProps {
  readonly params: Promise<{ path: string[] }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export const metadata: Metadata = { title: 'Feature page' };

/** The page's route context as Studio's entry context (scalars only). */
function launcherContext(context: Readonly<Record<string, unknown>>) {
  return Object.fromEntries(
    Object.entries(context).filter(
      (entry): entry is [string, string | number | boolean] =>
        typeof entry[1] === 'string' ||
        typeof entry[1] === 'number' ||
        typeof entry[1] === 'boolean',
    ),
  );
}

const CONVERSATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The query's single string values, kept as they came for a redirect. */
function queryValues(query: Readonly<Record<string, string | string[] | undefined>>) {
  return Object.fromEntries(
    Object.entries(query).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

export default async function CustomPage({ params, searchParams }: CustomPageProps) {
  const [{ path }, query] = await Promise.all([params, searchParams]);
  // A draft's page is named by its last segment (Studio links to its path in the draft).
  const slug = path.at(-1) ?? '';
  const actor = await requireActor();
  // The route context is a hint from the URL (the surface's context fields only); resources and
  // the access class re-authorize the job and record it names.
  const pageContext = eachform.pageContextFrom('custom.page', query);
  const draft = query[DRAFT_PREVIEW_PARAM];
  if (draft !== undefined) {
    if (actor.role !== 'admin' || typeof draft !== 'string' || !CONVERSATION.test(draft)) {
      notFound();
    }
    const { instance } = studioOptionsFor(actor);
    return (
      <StudioDraftPage
        key={`${actor.tenantId}:${draft}:${slug}`}
        conversation={draft}
        slug={slug}
        pageContext={pageContext}
        components={fieldOpsComponents}
        instance={instance}
        titleClassName="mb-6 text-2xl font-semibold"
      />
    );
  }
  const result = await eachform.resolvePage(trustedContextFor(actor), {
    surface: 'custom.page',
    path,
    pageContext,
  });
  if (result.status === 'not_found') notFound();
  if (result.status === 'ok' && !result.canonical) {
    redirect(customPageHref(result.path, queryValues(query)));
  }
  if (result.status === 'unavailable') {
    return (
      <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-4 text-amber-900">
        This page is unavailable right now. Diagnostic id: {result.diagnosticId}
      </p>
    );
  }
  return (
    <>
      {/* A child page's trail ("Equipment / Check out equipment"), like our job pages'. */}
      <div className="mb-4 empty:hidden">
        <EachformBreadcrumbs
          page={result.page}
          pageContext={pageContext}
          components={fieldOpsComponents}
        />
      </div>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <h1 className="text-2xl font-semibold">{result.page.title}</h1>
        {/* Renders only where the Studio drawer is mounted (admins). */}
        <StudioLauncher
          surface="custom.page"
          feature={result.page.panel.feature}
          context={launcherContext(pageContext)}
          className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100"
        />
      </div>
      <div className="mt-6">
        <EachformPage
          page={result.page}
          pageContext={pageContext}
          surface="custom.page"
          components={fieldOpsComponents}
          entityHref={fieldOpsEntityHref}
        />
      </div>
    </>
  );
}

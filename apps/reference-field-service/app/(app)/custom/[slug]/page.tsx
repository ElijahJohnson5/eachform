import { EachformPage } from '@eachform/react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { requireActor } from '../../../../src/server/auth/current-actor.ts';
import { eachform, trustedContextFor } from '../../../../src/server/eachform.ts';
import { fieldOpsComponents } from '../../../../src/ui/eachform-components.tsx';

// Every feature page lives here (`custom.page` surface): the app has no code per feature. The
// SDK asks the runtime which page this organization has under the slug, checks it against our
// own rule for feature pages and the page's audience, and resolves its data with our resource
// resolvers. Anything this user may not open is our ordinary 404.

interface CustomPageProps {
  readonly params: Promise<{ slug: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export const metadata: Metadata = { title: 'Feature page' };

export default async function CustomPage({ params, searchParams }: CustomPageProps) {
  const [{ slug }, query] = await Promise.all([params, searchParams]);
  const actor = await requireActor();
  // The route context is a hint from the URL; resources re-authorize the job it names.
  const jobId = typeof query['jobId'] === 'string' ? query['jobId'] : undefined;
  const pageContext = jobId === undefined ? {} : { jobId };
  const result = await eachform.resolvePage(trustedContextFor(actor), {
    surface: 'custom.page',
    slug,
    pageContext,
  });
  if (result.status === 'not_found') notFound();
  if (result.status === 'unavailable') {
    return (
      <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-4 text-amber-900">
        This page is unavailable right now. Diagnostic id: {result.diagnosticId}
      </p>
    );
  }
  return (
    <>
      <h1 className="text-2xl font-semibold">{result.page.title}</h1>
      <div className="mt-6">
        <EachformPage
          page={result.page}
          pageContext={pageContext}
          components={fieldOpsComponents}
        />
      </div>
    </>
  );
}

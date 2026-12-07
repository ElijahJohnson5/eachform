import type { JsonObject } from '@eachform/react';

import { ConsoleDraftPage, useConsoleStudio } from '@/components/eachform/console-studio.tsx';
import { AppLayout } from '@/layouts/app-layout.tsx';
import type { OrgContext } from '@/types/index.ts';

interface Props {
  org: OrgContext;
  conversation: string;
  slug: string;
  path: string[];
  pageContext: JsonObject;
}

/**
 * A Studio draft's page at its own path (`?eachform-preview=<conversation>`), before it is
 * published: for the owner or engineer drafting it. Studio's relay serves the draft, with the
 * organization's data read only or with sample data; nothing a form here does is saved.
 */
export default function Draft({ org, conversation, slug, pageContext }: Props) {
  const studio = useConsoleStudio();
  return (
    <AppLayout org={org} title="Draft page" crumbs={[{ label: 'Draft page' }]}>
      <div data-testid="custom-draft-page" className="grid max-w-4xl gap-6">
        {studio !== null && (
          <ConsoleDraftPage
            studio={studio}
            conversation={conversation}
            slug={slug}
            pageContext={pageContext}
          />
        )}
      </div>
    </AppLayout>
  );
}

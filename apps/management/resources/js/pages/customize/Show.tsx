import { PageHeader } from '@/components/common.tsx';
import { ConsoleStudioPage, useConsoleStudio } from '@/components/eachform/console-studio.tsx';
import { AppLayout } from '@/layouts/app-layout.tsx';
import type { OrgContext } from '@/types/index.ts';

interface Props {
  org: OrgContext;
}

/**
 * Studio as a page, under the organization's settings (DF-8b): what the organization has
 * customized, and publishing, restoring and turning things off. Owners and engineers also draft
 * here (and from Customize on any page); publishers publish. The server serves this page only to
 * them, while Studio is on.
 */
export default function Show({ org }: Props) {
  const studio = useConsoleStudio();
  return (
    <AppLayout org={org} title="Customize" crumbs={[{ label: 'Customize' }]}>
      <PageHeader
        title="Customize"
        description={
          studio?.canAuthor
            ? `Change how the Console works for ${org.name}. Drafts are yours until you publish them; publishing follows Eachform’s publish policy.`
            : `Publish, restore or turn off what ${org.name} has customized. Owners and engineers draft the changes.`
        }
      />
      {studio !== null && <ConsoleStudioPage studio={studio} />}
    </AppLayout>
  );
}

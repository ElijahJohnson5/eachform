import { Link } from '@inertiajs/react';

import { ActivityFeed } from '@/components/activity-feed.tsx';
import { PageHeader, Section } from '@/components/common.tsx';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { routes } from '@/lib/routes.ts';
import type { ActivityEntry, AppRef, OrgContext } from '@/types/index.ts';

interface Props {
  org: OrgContext;
  app: AppRef;
  activity: ActivityEntry[];
}

export default function Index({ org, app, activity }: Props) {
  return (
    <AppLayout org={org} app={app} title="Activity" crumbs={[{ label: 'Activity' }]}>
      <PageHeader
        title="Activity"
        description={
          <>
            What your tenants asked for and got, and what your team installed or decided for them,
            newest first. Every change to your organization, with who made it, is in the{' '}
            <Link
              href={routes.audit(org.slug)}
              className="underline decoration-rule-strong underline-offset-4"
            >
              audit log
            </Link>
            .
          </>
        }
      />
      <Section title={activity.length >= 100 ? 'The latest 100 events' : 'All events'}>
        <ActivityFeed org={org.slug} app={app.slug} entries={activity} />
      </Section>
    </AppLayout>
  );
}

import { Link } from '@inertiajs/react';

import { ActivityFeed } from '@/components/activity-feed.tsx';
import { AttentionList } from '@/components/attention-list.tsx';
import type { AttentionItem } from '@/components/attention-list.tsx';
import { EmptyState, PageHeader, Section } from '@/components/common.tsx';
import { ConsoleSlot } from '@/components/eachform/console-slot.tsx';
import { EnvironmentHealthList } from '@/components/environment-health.tsx';
import type { EnvironmentHealth } from '@/components/environment-health.tsx';
import { SetupChecklist } from '@/components/setup-checklist.tsx';
import type { Setup } from '@/components/setup-checklist.tsx';
import { Button } from '@/components/ui/button';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { plural } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import type { ActivityEntry, AppRef, EnvironmentRef, Feature, OrgContext } from '@/types/index.ts';

interface Props {
  org: OrgContext;
  app: AppRef;
  environments: EnvironmentRef[];
  features: Feature[];
  attention: AttentionItem[];
  health: EnvironmentHealth[];
  activity: ActivityEntry[];
  /** Environments still being set up. */
  setup: Setup[];
}

/** The application's overview: what needs someone, how environments are doing, what tenants did. */
export default function Show({
  org,
  app,
  environments,
  features,
  attention,
  health,
  activity,
  setup,
}: Props) {
  const needing = attention.filter((item) => item.kind !== 'artifact_unapproved').length;
  return (
    <AppLayout org={org} app={app} title={app.name}>
      <PageHeader
        title={app.name}
        description={
          needing > 0
            ? `${plural(needing, 'thing')} ${needing === 1 ? 'needs' : 'need'} you. Each one links to where you act.`
            : setup.length > 0
              ? `Finish setting up ${setup.map((environment) => environment.environment).join(' and ')} below; nothing else needs you yet.`
              : 'Nothing needs you right now. Your tenants’ latest changes and your environments are below.'
        }
        meta={
          <span className="text-graphite">
            {plural(features.length, 'feature')} in {plural(environments.length, 'environment')}
          </span>
        }
      />

      {environments.length === 0 ? (
        <Section title="Set up your first environment">
          <EmptyState
            title="No environments yet"
            action={
              org.can.manageEnvironments ? (
                <Button asChild>
                  <Link href={routes.environments(org.slug, app.slug)}>Create an environment</Link>
                </Button>
              ) : undefined
            }
          >
            An environment is where your app runs features for tenants, for example development or
            production.
            {!org.can.manageEnvironments && ' An owner creates them.'}
          </EmptyState>
        </Section>
      ) : (
        <>
          {setup.map((environment) => (
            <SetupChecklist
              key={environment.environment}
              org={org.slug}
              app={app.slug}
              setup={environment}
            />
          ))}
          <ConsoleSlot name="overview.attention" context={{ app: app.slug }} />
          <Section title="Needs your attention">
            <AttentionList org={org.slug} app={app.slug} items={attention} />
          </Section>

          <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_22rem]">
            <Section
              title="Recent tenant activity"
              actions={
                activity.length === 0 ? undefined : (
                  <Link
                    href={routes.activity(org.slug, app.slug)}
                    className="text-sm text-graphite underline decoration-rule-strong underline-offset-4 hover:text-ink"
                  >
                    All activity
                  </Link>
                )
              }
            >
              <ActivityFeed org={org.slug} app={app.slug} entries={activity} />
            </Section>
            <Section title="Environments">
              <EnvironmentHealthList org={org.slug} app={app.slug} environments={health} />
            </Section>
          </div>
        </>
      )}
    </AppLayout>
  );
}

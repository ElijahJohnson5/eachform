import { Link } from '@inertiajs/react';

import { EmptyState, PageHeader } from '@/components/common.tsx';
import { AwaitingApproval, RecentBuilds, RecentChanges } from '@/components/dashboard-lists.tsx';
import { EnvironmentHealthList } from '@/components/environment-health.tsx';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { plural } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import type { ApplicationOverview, OrganizationOverview } from '@/types/dashboard.ts';
import type { Role } from '@/types/index.ts';

interface Props {
  name: string;
  overview: OrganizationOverview[];
}

const ROLE_WORDS: Record<Role, string> = {
  owner: 'You own this organization',
  engineer: 'You’re an engineer here',
  publisher: 'You’re a publisher here',
  viewer: 'You can look around here',
};

/** Every organization you belong to: what needs you in each application, and what changed. */
export default function Dashboard({ name, overview }: Props) {
  const reviews = overview.reduce(
    (sum, org) => sum + org.applications.reduce((count, app) => count + app.pendingReviews, 0),
    0,
  );
  const approvals = overview.reduce((sum, org) => sum + org.awaitingApproval.length, 0);
  const needs = [
    reviews > 0 ? `${plural(reviews, 'tenant request')} waiting for review` : null,
    approvals > 0 ? `${plural(approvals, 'build')} waiting for approval` : null,
  ].filter((line): line is string => line !== null);
  return (
    <AppLayout title="Overview" crumbs={[{ label: 'Overview' }]}>
      <PageHeader
        title="Overview"
        description={`Signed in as ${name}. Each application you work on, what needs you there, and what changed lately.`}
        meta={
          overview.length > 0 && (
            <span className={needs.length > 0 ? 'font-semibold text-drift' : 'text-graphite'}>
              {needs.length > 0 ? `${needs.join(' and ')}.` : 'Nothing is waiting for you.'}
            </span>
          )
        }
      />

      {overview.length === 0 ? (
        <EmptyState title="You aren’t in an organization yet">
          An owner adds you by invitation. Open the link in the email to join.
        </EmptyState>
      ) : (
        overview.map((org) => <OrganizationBlock key={org.slug} org={org} />)
      )}
    </AppLayout>
  );
}

function OrganizationBlock({ org }: { org: OrganizationOverview }) {
  return (
    <section aria-labelledby={`org-${org.slug}`} className="grid gap-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-rule pb-3">
        <span
          aria-hidden
          className="flex size-7 items-center justify-center rounded-md bg-ink text-sm font-bold text-surface"
        >
          {org.name.slice(0, 1).toUpperCase()}
        </span>
        <h2 id={`org-${org.slug}`} className="text-xl font-bold tracking-[-0.015em]">
          <Link href={routes.org(org.slug)} className="hover:underline hover:underline-offset-4">
            {org.name}
          </Link>
        </h2>
        <span className="text-sm text-graphite">{ROLE_WORDS[org.role]}</span>
        <span className="flex items-center gap-4 text-sm sm:ml-auto">
          <Link href={routes.members(org.slug)} className="text-graphite hover:text-ink">
            Members
          </Link>
          <Link href={routes.audit(org.slug)} className="text-graphite hover:text-ink">
            Audit log
          </Link>
        </span>
      </div>

      {org.applications.length === 0 ? (
        <EmptyState
          title="No applications yet"
          action={
            <Link href={routes.org(org.slug)} className="text-sm font-semibold underline">
              Register an application
            </Link>
          }
        >
          An application is your product, the one tenants’ features are delivered into.
        </EmptyState>
      ) : (
        <div
          className={
            org.applications.length > 1 ? 'grid items-start gap-4 xl:grid-cols-2' : 'grid gap-4'
          }
        >
          {org.applications.map((app) => (
            <ApplicationCard key={app.slug} org={org} app={app} />
          ))}
        </div>
      )}

      <div className="grid items-start gap-4 lg:grid-cols-3">
        <AwaitingApproval org={org} />
        <RecentBuilds org={org} />
        <RecentChanges org={org} />
      </div>
    </section>
  );
}

function ApplicationCard({ org, app }: { org: OrganizationOverview; app: ApplicationOverview }) {
  const approvals = org.awaitingApproval.filter((artifact) => artifact.app === app.slug).length;
  return (
    <article className="grid min-w-0 gap-3 rounded-lg border border-rule bg-surface p-5">
      <header className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="text-[1.05rem] font-bold">
          <Link
            href={routes.app(org.slug, app.slug)}
            className="hover:underline hover:underline-offset-4"
          >
            {app.name}
          </Link>
        </h3>
        <span className="text-sm text-graphite">
          {plural(app.featureCount, 'feature')}, {plural(app.environments.length, 'environment')}
        </span>
      </header>

      {(app.pendingReviews > 0 || approvals > 0) && (
        <ul className="grid gap-px overflow-hidden rounded-md border border-rule bg-rule">
          {app.pendingReviews > 0 && (
            <li className="relative bg-surface py-2.5 pr-3 pl-4 text-sm before:absolute before:inset-y-0 before:left-0 before:w-1 before:bg-drift">
              <Link
                href={routes.reviews(org.slug, app.slug)}
                className="font-semibold hover:underline hover:underline-offset-4"
              >
                {plural(app.pendingReviews, 'tenant request')} waiting for your review
              </Link>
            </li>
          )}
          {approvals > 0 && (
            <li className="relative bg-surface py-2.5 pr-3 pl-4 text-sm before:absolute before:inset-y-0 before:left-0 before:w-1 before:bg-seal">
              <Link
                href={routes.app(org.slug, app.slug)}
                className="font-semibold hover:underline hover:underline-offset-4"
              >
                {plural(approvals, 'build')} waiting for approval
              </Link>
            </li>
          )}
        </ul>
      )}

      {app.environments.length === 0 ? (
        <EmptyState title="No environments yet">
          An owner creates one on the{' '}
          <Link href={routes.app(org.slug, app.slug)} className="underline">
            application page
          </Link>
          .
        </EmptyState>
      ) : (
        <EnvironmentHealthList org={org.slug} app={app.slug} environments={app.environments} />
      )}
    </article>
  );
}

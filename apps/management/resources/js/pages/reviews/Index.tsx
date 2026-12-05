import { Link } from '@inertiajs/react';

import { EmptyState, PageHeader, RelativeTime, Section } from '@/components/common.tsx';
import { StudioStatePill } from '@/components/status.tsx';
import { Button } from '@/components/ui/button';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { plural } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import { featureName, summarize, tenantName } from '@/lib/vocabulary.ts';
import type { AppRef, OrgContext, ReviewRow } from '@/types/index.ts';

interface Props {
  org: OrgContext;
  app: AppRef;
  inbox: { waiting: ReviewRow[]; decided: ReviewRow[] };
}

export default function Index({ org, app, inbox }: Props) {
  const { waiting, decided } = inbox;
  return (
    <AppLayout org={org} app={app} title="Reviews" crumbs={[{ label: 'Reviews' }]}>
      <PageHeader
        title="Reviews"
        description="Changes your tenants made in Studio and asked to publish. Each one waits here until someone who can approve and install decides."
      />

      <Section
        title={
          waiting.length === 0 ? 'Waiting for review' : `Waiting for review (${waiting.length})`
        }
        description={waiting.length > 1 ? 'Oldest first.' : undefined}
      >
        {waiting.length === 0 ? (
          <EmptyState title="Nothing is waiting for you">
            When a tenant asks to publish a change from Studio, it shows up here with what it
            changes and a preview.
          </EmptyState>
        ) : (
          <ul className="grid gap-px overflow-hidden rounded-md border border-rule bg-rule">
            {waiting.map((row) => (
              <WaitingRow key={row.id} org={org.slug} app={app.slug} row={row} />
            ))}
          </ul>
        )}
      </Section>

      <Section
        title="Decided recently"
        description="What became of the latest requests, in the words your tenants see."
      >
        {decided.length === 0 ? (
          <EmptyState title="No decisions yet" />
        ) : (
          <ul className="grid">
            {decided.map((row) => (
              <li
                key={row.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 border-b border-rule/70 py-2.5 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_9rem_8rem]"
              >
                <Link
                  href={routes.review(org.slug, app.slug, row.environment, row.id)}
                  className="min-w-0 truncate text-sm hover:underline hover:underline-offset-4"
                >
                  <span className="font-semibold">{tenantName(row.tenant)}</span>{' '}
                  <span className="text-graphite">
                    {row.kind === 'rollback' ? 'restore of' : ''} {featureName(row.feature)}{' '}
                    {row.version}
                  </span>
                </Link>
                <span>
                  {row.studioState !== null && <StudioStatePill state={row.studioState} />}
                </span>
                <span className="col-span-2 text-xs text-graphite sm:col-span-1 sm:text-right">
                  {row.environment}, <RelativeTime value={row.decidedAt ?? row.requestedAt} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </AppLayout>
  );
}

function WaitingRow({ org, app, row }: { org: string; app: string; row: ReviewRow }) {
  const href = routes.review(org, app, row.environment, row.id);
  return (
    <li className="relative grid gap-3 bg-surface py-4 pr-4 pl-5 before:absolute before:inset-y-0 before:left-0 before:w-1 before:bg-drift sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
      <div className="grid min-w-0 gap-1">
        <p className="text-[0.98rem] text-pretty">
          <Link href={href} className="font-bold hover:underline hover:underline-offset-4">
            {tenantName(row.tenant)}
          </Link>{' '}
          wants to publish <span className="font-semibold">{featureName(row.feature)}</span>{' '}
          {row.version}
        </p>
        <p className="text-sm text-pretty text-graphite">{summarize(row.summary)}</p>
        <p className="text-xs text-graphite">
          Asked <RelativeTime value={row.requestedAt} /> in {row.environment},{' '}
          {row.origin === 'studio_draft'
            ? 'from their own Studio draft'
            : 'from a revision you offered'}
          {row.summary !== null &&
            row.summary.changes.length > 0 &&
            `, ${plural(row.summary.changes.length, 'change')}`}
        </p>
      </div>
      <Button asChild variant="outline" className="justify-self-start sm:justify-self-end">
        <Link
          href={href}
          aria-label={`Review ${featureName(row.feature)} for ${tenantName(row.tenant)}`}
        >
          Review
        </Link>
      </Button>
    </li>
  );
}

import { Link } from '@inertiajs/react';

import { EmptyState, PageHeader, RelativeTime, Section } from '@/components/common.tsx';
import { OutcomePill } from '@/components/policy/outcome.tsx';
import { StudioStatePill } from '@/components/status.tsx';
import { Button } from '@/components/ui/button';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { reasonSentence } from '@/lib/decisions.ts';
import { plural } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import { featureName, summarize, tenantName } from '@/lib/vocabulary.ts';
import type { AppRef, OrgContext, ReviewRow } from '@/types/index.ts';
import type { DecisionRow } from '@/types/policy.ts';

interface Props {
  org: OrgContext;
  app: AppRef;
  inbox: { waiting: ReviewRow[]; decided: ReviewRow[]; refusedByPolicy: DecisionRow[] };
}

type Decided = { at: string; request: ReviewRow } | { at: string; denial: DecisionRow };

const DECIDED_SHOWN = 20;

export default function Index({ org, app, inbox }: Props) {
  const { waiting } = inbox;
  const decided: Decided[] = [
    ...inbox.decided.map((request) => ({ at: request.decidedAt ?? request.requestedAt, request })),
    ...inbox.refusedByPolicy.map((denial) => ({ at: denial.at, denial })),
  ]
    .toSorted((a, b) => b.at.localeCompare(a.at))
    .slice(0, DECIDED_SHOWN);
  return (
    <AppLayout org={org} app={app} title="Reviews" crumbs={[{ label: 'Reviews' }]}>
      <PageHeader
        title="Reviews"
        description="Changes your tenants made in Studio that your publish policy sends to you. Each one waits here until someone who can approve and install decides."
      />

      <Section
        title={
          waiting.length === 0 ? 'Waiting for review' : `Waiting for review (${waiting.length})`
        }
        description={waiting.length > 1 ? 'Oldest first.' : undefined}
      >
        {waiting.length === 0 ? (
          <EmptyState title="Nothing is waiting for you">
            When a tenant asks to publish a change your policy doesn’t publish on its own, it shows
            up here with what it changes, why it waits and a preview.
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
        description="What became of the latest requests, including the ones your policy refused before they reached you."
      >
        {decided.length === 0 ? (
          <EmptyState title="No decisions yet">
            Approvals, refusals and what your policy refused show up here.
          </EmptyState>
        ) : (
          <ul className="grid">
            {decided.map((item) =>
              'request' in item ? (
                <DecidedRow
                  key={item.request.id}
                  org={org.slug}
                  app={app.slug}
                  row={item.request}
                />
              ) : (
                <DenialRow key={item.denial.id} org={org.slug} app={app.slug} row={item.denial} />
              ),
            )}
          </ul>
        )}
      </Section>
    </AppLayout>
  );
}

const DECIDED_ROW =
  'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 border-b border-rule/70 py-2.5 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_10rem_9rem]';

function DecidedRow({ org, app, row }: { org: string; app: string; row: ReviewRow }) {
  return (
    <li className={DECIDED_ROW}>
      <Link
        href={routes.review(org, app, row.environment, row.id)}
        className="min-w-0 text-sm text-pretty hover:underline hover:underline-offset-4"
      >
        <span className="font-semibold">{tenantName(row.tenant)}</span>{' '}
        <span className="text-graphite">
          {row.kind === 'rollback' ? 'restore of ' : ''}
          {featureName(row.feature, row.featureName)} {row.version}
          {row.decidedBy === 'policy' && ', decided by your policy'}
        </span>
      </Link>
      <span>{row.studioState !== null && <StudioStatePill state={row.studioState} />}</span>
      <span className="col-span-2 text-xs text-graphite sm:col-span-1 sm:text-right">
        {row.environment}, <RelativeTime value={row.decidedAt ?? row.requestedAt} />
      </span>
    </li>
  );
}

/** A request the policy refused outright: it never queued, so it links to the decision. */
function DenialRow({ org, app, row }: { org: string; app: string; row: DecisionRow }) {
  const told = row.reasons[0];
  return (
    <li className={DECIDED_ROW}>
      <span className="grid min-w-0 gap-0.5 text-sm">
        <Link
          href={routes.decision(org, app, row.environment, row.id)}
          className="text-pretty hover:underline hover:underline-offset-4"
        >
          <span className="font-semibold">{tenantName(row.tenant)}</span>{' '}
          <span className="text-graphite">
            {row.kind === 'rollback' ? 'restore of ' : ''}
            {featureName(row.feature)} {row.version}, refused by your policy
          </span>
        </Link>
        {told !== undefined && (
          <span className="text-xs text-pretty text-graphite">The tenant was told: “{told}”</span>
        )}
      </span>
      <span>
        <OutcomePill outcome="deny" />
      </span>
      <span className="col-span-2 text-xs text-graphite sm:col-span-1 sm:text-right">
        {row.environment}, <RelativeTime value={row.at} />
      </span>
    </li>
  );
}

function WaitingRow({ org, app, row }: { org: string; app: string; row: ReviewRow }) {
  const href = routes.review(org, app, row.environment, row.id);
  const restore = row.kind === 'rollback';
  const [first, ...more] = row.policyReasons;
  return (
    <li className="relative grid gap-3 bg-surface py-4 pr-4 pl-5 before:absolute before:inset-y-0 before:left-0 before:w-1 before:bg-drift sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
      <div className="grid min-w-0 gap-1">
        <p className="text-[0.98rem] text-pretty">
          <Link href={href} className="font-bold hover:underline hover:underline-offset-4">
            {tenantName(row.tenant)}
          </Link>{' '}
          {restore ? (
            <>
              wants to restore{' '}
              <span className="font-semibold">{featureName(row.feature, row.featureName)}</span> to{' '}
              {row.version}
            </>
          ) : (
            <>
              wants to publish{' '}
              <span className="font-semibold">{featureName(row.feature, row.featureName)}</span>{' '}
              {row.version}
            </>
          )}
        </p>
        <p className="text-sm text-pretty text-graphite">
          {restore
            ? 'Back to a revision you approved before, as it ran then.'
            : summarize(row.summary)}
        </p>
        {first !== undefined && (
          <p className="text-sm text-pretty">
            <span className="font-semibold">Why it waits:</span> {reasonSentence(first, 'review')}
            {more.length > 0 && (
              <span className="text-graphite"> And {plural(more.length, 'more reason')}.</span>
            )}
          </p>
        )}
        <p className="text-xs text-graphite">
          Asked <RelativeTime value={row.requestedAt} /> in {row.environment},{' '}
          {row.origin === 'studio_draft'
            ? 'from their own Studio draft'
            : row.origin === 'restore'
              ? 'from Studio’s history'
              : 'from a revision you offered'}
          {!restore &&
            row.summary !== null &&
            row.summary.changes.length > 0 &&
            `, ${plural(row.summary.changes.length, 'change')}`}
        </p>
      </div>
      <Button asChild variant="outline" className="justify-self-start sm:justify-self-end">
        <Link
          href={href}
          aria-label={`Review ${featureName(row.feature, row.featureName)} for ${tenantName(row.tenant)}`}
        >
          Review
        </Link>
      </Button>
    </li>
  );
}

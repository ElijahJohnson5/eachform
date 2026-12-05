import { Link } from '@inertiajs/react';
import { cn } from 'cn';
import { CircleCheckIcon } from 'lucide-react';
import type { ReactNode } from 'react';

import { RelativeTime } from '@/components/common.tsx';
import type { Tone } from '@/components/common.tsx';
import { Button } from '@/components/ui/button';
import { plural } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import { featureName, tenantName } from '@/lib/vocabulary.ts';
import type { TenantRef } from '@/types/index.ts';

/** What needs the provider (src/actions/console_overview.rs `AttentionItem`). */
export type AttentionItem =
  | {
      kind: 'review_waiting';
      id: string;
      environment: string;
      tenant: TenantRef;
      feature: string;
      version: string;
      requestKind: 'publish' | 'rollback';
      at: string;
    }
  | { kind: 'more_reviews'; count: number }
  | {
      kind: 'rollout_blocked';
      environment: string;
      tenant: TenantRef;
      hook: string;
      suspended: boolean;
      message: string | null;
      at: string;
    }
  | {
      kind: 'runtime_failing';
      environment: string;
      instanceId: string;
      code: string | null;
      at: string;
    }
  | {
      kind: 'runtimes_behind';
      environment: string;
      desired: number;
      oldest: number;
      behind: number;
      total: number;
    }
  | {
      kind: 'publication_pending';
      id: string;
      environment: string;
      tenant: TenantRef;
      feature: string;
      version: string;
      requestKind: 'publish' | 'rollback';
      decidedBy: 'policy' | 'provider';
      reason: string | null;
      at: string;
    }
  | { kind: 'policy_not_ready'; environment: string }
  | {
      kind: 'build_failed';
      id: string;
      feature: string;
      environment: string | null;
      error: string | null;
      expired: boolean;
      at: string;
    }
  | { kind: 'artifact_unapproved'; buildId: string; feature: string; version: string; at: string };

interface Row {
  key: string;
  tone: Tone;
  title: ReactNode;
  detail?: ReactNode;
  at?: string;
  href: string;
  action: string;
}

const RAIL: Record<Tone, string> = {
  ok: 'before:bg-synced',
  warn: 'before:bg-drift',
  bad: 'before:bg-halted',
  idle: 'before:bg-dormant/60',
  busy: 'before:bg-seal',
};

function row(org: string, app: string, item: AttentionItem, index: number): Row {
  const environment = (name: string) => routes.environment(org, app, name);
  switch (item.kind) {
    case 'review_waiting':
      return {
        key: item.id,
        tone: 'warn',
        title: (
          <>
            <strong>{tenantName(item.tenant)}</strong>{' '}
            {item.requestKind === 'rollback' ? (
              <>
                wants to restore <strong>{featureName(item.feature)}</strong> to {item.version}
              </>
            ) : (
              <>
                wants to publish <strong>{featureName(item.feature)}</strong> {item.version}
              </>
            )}
          </>
        ),
        detail: `Waiting for review in ${item.environment}.`,
        at: item.at,
        href: routes.review(org, app, item.environment, item.id),
        action: 'Review',
      };
    case 'more_reviews':
      return {
        key: 'more-reviews',
        tone: 'warn',
        title: `${plural(item.count, 'more request')} waiting for review`,
        href: routes.reviews(org, app),
        action: 'See all',
      };
    case 'rollout_blocked':
      return {
        key: `rollout:${item.environment}:${item.tenant.externalId}:${item.hook}`,
        tone: 'bad',
        title: (
          <>
            The <code className="text-[0.85em]">{item.hook}</code> guard is{' '}
            {item.suspended ? 'suspended' : 'blocked'} for{' '}
            <strong>{tenantName(item.tenant)}</strong>
          </>
        ),
        detail: `${item.message ?? 'Your app reported no reason.'} Changes that need this guard stay blocked until your app switches it on again (${item.environment}).`,
        at: item.at,
        href: `${environment(item.environment)}/installations`,
        action: 'See installs',
      };
    case 'runtime_failing':
      return {
        key: `runtime:${item.environment}:${item.instanceId}`,
        tone: 'bad',
        title: (
          <>
            A runtime in <strong>{item.environment}</strong> reports an error
          </>
        ),
        detail: `${item.instanceId}${item.code === null ? '' : ` says ${item.code}`}. Tenants keep what it ran before.`,
        at: item.at,
        href: environment(item.environment),
        action: 'See runtimes',
      };
    case 'runtimes_behind':
      return {
        key: `behind:${item.environment}`,
        tone: 'warn',
        title: (
          <>
            {item.behind === item.total
              ? 'Every runtime'
              : `${item.behind} of ${item.total} runtimes`}{' '}
            in <strong>{item.environment}</strong>{' '}
            {item.behind === 1 && item.total === 1 ? 'is' : 'are'} behind
          </>
        ),
        detail: `Tenants’ latest changes reach people once a runtime picks up generation ${item.desired}; the oldest is still on ${item.oldest}.`,
        href: environment(item.environment),
        action: 'See runtimes',
      };
    case 'publication_pending':
      return {
        key: `pending:${item.id}`,
        tone: 'busy',
        title: (
          <>
            <strong>{featureName(item.feature)}</strong> {item.version} hasn’t reached{' '}
            <strong>{tenantName(item.tenant)}</strong> yet
          </>
        ),
        detail: `${item.decidedBy === 'policy' ? 'Published automatically' : 'Approved'} in ${item.environment}. ${item.reason ?? 'It goes live once a runtime picks up the new generation.'}`,
        at: item.at,
        href: routes.review(org, app, item.environment, item.id),
        action: 'See request',
      };
    case 'policy_not_ready':
      return {
        key: `policy:${item.environment}`,
        tone: 'warn',
        title: (
          <>
            Nothing is published automatically in <strong>{item.environment}</strong> yet
          </>
        ),
        detail:
          'Your publish policy would publish some changes on its own, but no capability catalog is registered for the active contract, so every request waits for review.',
        href: routes.policy(org, app, item.environment),
        action: 'See how to fix',
      };
    case 'build_failed':
      return {
        key: `build:${item.id}`,
        tone: 'bad',
        title: (
          <>
            The latest build of <strong>{featureName(item.feature)}</strong>{' '}
            {item.expired ? 'expired' : 'failed'}
          </>
        ),
        detail: item.error ?? (item.expired ? 'No build worker finished it in time.' : undefined),
        at: item.at,
        href: routes.build(org, app, item.id),
        action: 'See build',
      };
    default: // 'artifact_unapproved'; narrowed, so a new kind fails to compile
      return {
        key: `artifact:${item.buildId}:${index}`,
        tone: 'busy',
        title: (
          <>
            <strong>{featureName(item.feature)}</strong> {item.version} is built and waiting for
            approval
          </>
        ),
        detail: 'Approve it to offer it to tenants or install it.',
        at: item.at,
        href: routes.build(org, app, item.buildId),
        action: 'See build',
      };
  }
}

/** The overview's docket: one row per thing that needs someone, each with where to act. */
export function AttentionList({
  org,
  app,
  items,
}: {
  org: string;
  app: string;
  items: AttentionItem[];
}) {
  if (items.length === 0) {
    return (
      <div className="flex items-start gap-3 rounded-md bg-synced-soft/60 px-4 py-3.5 text-sm">
        <CircleCheckIcon aria-hidden className="mt-0.5 size-4.5 shrink-0 text-synced" />
        <div className="grid gap-0.5">
          <p className="font-semibold">Nothing needs you right now</p>
          <p className="text-graphite">
            No requests are waiting, runtimes are up to date and the latest builds passed. New
            requests from your tenants appear here.
          </p>
        </div>
      </div>
    );
  }
  return (
    <ul className="grid gap-px overflow-hidden rounded-md border border-rule bg-rule">
      {items.map((item, index) => {
        const { key, tone, title, detail, at, href, action } = row(org, app, item, index);
        return (
          <li
            key={key}
            className={cn(
              'relative grid gap-2 bg-surface py-3.5 pr-4 pl-5 before:absolute before:inset-y-0 before:left-0 before:w-1 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center',
              RAIL[tone],
            )}
          >
            <div className="grid min-w-0 gap-0.5">
              <p className="text-[0.95rem] text-pretty [&_strong]:font-semibold">{title}</p>
              {(detail !== undefined || at !== undefined) && (
                <p className="text-sm text-pretty text-graphite">
                  {detail}
                  {at !== undefined && (
                    <>
                      {detail === undefined ? '' : ' '}
                      <RelativeTime value={at} className="text-xs" />
                    </>
                  )}
                </p>
              )}
            </div>
            <Button
              asChild
              variant="outline"
              size="sm"
              className="justify-self-start sm:justify-self-end"
            >
              <Link href={href}>{action}</Link>
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

import { Link } from '@inertiajs/react';
import type { ReactNode } from 'react';

import { EmptyState, RelativeTime, StateDot } from '@/components/common.tsx';
import type { Tone } from '@/components/common.tsx';
import { routes } from '@/lib/routes.ts';
import { featureName, tenantName } from '@/lib/vocabulary.ts';
import type { ActivityEntry } from '@/types/index.ts';

const TONES: Record<ActivityEntry['kind'], Tone> = {
  published: 'ok',
  installed: 'ok',
  updated: 'ok',
  restored: 'ok',
  rolled_back: 'idle',
  turned_off: 'idle',
  requested: 'warn',
  refused: 'bad',
  stale: 'idle',
};

/** One entry as a sentence about the tenant. */
export function activitySentence(entry: ActivityEntry): ReactNode {
  const tenant = <strong>{tenantName(entry.tenant)}</strong>;
  const feature = (
    <>
      <strong>{featureName(entry.feature)}</strong>
      {entry.version === null ? '' : ` ${entry.version}`}
    </>
  );
  switch (entry.kind) {
    case 'published':
      return (
        <>
          {tenant} got {feature} through an approved request
        </>
      );
    case 'installed':
      return (
        <>
          Your team installed {feature} for {tenant}
        </>
      );
    case 'updated':
      return (
        <>
          Your team moved {tenant} to {feature}
        </>
      );
    case 'turned_off':
      return (
        <>
          Your team turned {feature} off for {tenant}
        </>
      );
    case 'rolled_back':
      return (
        <>
          Your team rolled {tenant} back to {feature}
        </>
      );
    case 'restored':
      return (
        <>
          {tenant} restored {feature} from Studio
        </>
      );
    case 'requested':
      return (
        <>
          {tenant} asked to publish {feature}
        </>
      );
    case 'refused':
      return (
        <>
          {entry.actor ?? 'Your team'} refused {feature} for {tenant}
        </>
      );
    default: // 'stale'; narrowed, so a new kind fails to compile
      return (
        <>
          {tenant}’s request for {feature} went out of date
        </>
      );
  }
}

/** What tenants did and what was decided for them, newest first. */
export function ActivityFeed({
  org,
  app,
  entries,
}: {
  org: string;
  app: string;
  entries: ActivityEntry[];
}) {
  if (entries.length === 0) {
    return (
      <EmptyState title="No tenant activity yet">
        Installs, publications and requests from Studio show up here as they happen.
      </EmptyState>
    );
  }
  return (
    <ol className="grid">
      {entries.map((entry, index) => (
        <li
          // oxlint-disable-next-line react/no-array-index-key -- entries have no id of their own
          key={`${entry.kind}:${entry.at}:${index}`}
          className="grid grid-cols-[0.5rem_minmax(0,1fr)] items-baseline gap-x-3 border-b border-rule/70 py-2.5 last:border-b-0"
        >
          <StateDot tone={TONES[entry.kind]} className="translate-y-[-1px]" />
          <div className="grid min-w-0 gap-0.5">
            <p className="text-sm text-pretty [&_strong]:font-semibold">
              {activitySentence(entry)}
              {entry.kind === 'refused' && entry.reason !== null && (
                <span className="text-graphite">: “{entry.reason}”</span>
              )}
            </p>
            <p className="text-xs text-graphite">
              {entry.environment}, <RelativeTime value={entry.at} />
              {entry.request !== null && (
                <>
                  {', '}
                  <Link
                    href={routes.review(org, app, entry.environment, entry.request)}
                    className="underline decoration-rule-strong underline-offset-2 hover:text-ink"
                  >
                    see the request
                  </Link>
                </>
              )}
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}

import { Link } from '@inertiajs/react';
import type { ReactNode } from 'react';

import { Digest, RelativeTime, StateDot } from '@/components/common.tsx';
import type { Tone } from '@/components/common.tsx';
import { routes } from '@/lib/routes.ts';
import { featureName } from '@/lib/vocabulary.ts';
import type { OrganizationOverview } from '@/types/dashboard.ts';
import type { BuildState } from '@/types/index.ts';

function Panel({
  title,
  children,
  footer,
  seal = false,
}: {
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  seal?: boolean;
}) {
  return (
    <section className="grid content-start gap-3 overflow-hidden rounded-lg border border-rule bg-surface">
      {seal && <div aria-hidden className="h-1 bg-seal" />}
      <h3 className={seal ? 'px-4 text-sm font-bold' : 'px-4 pt-4 text-sm font-bold'}>{title}</h3>
      <div className="px-4">{children}</div>
      {footer !== undefined && <div className="px-4 pb-4">{footer}</div>}
      {footer === undefined && <div className="pb-1" />}
    </section>
  );
}

/**
 * Built revisions no publisher has approved yet. Approving binds a digest, so the panel uses the
 * decision surface when something waits.
 */
export function AwaitingApproval({ org }: { org: OrganizationOverview }) {
  const waiting = org.awaitingApproval;
  return (
    <Panel title="Builds waiting for approval" seal={waiting.length > 0}>
      {waiting.length === 0 ? (
        <p className="pb-3 text-sm text-graphite">Every finished build has been approved.</p>
      ) : (
        <ul className="grid gap-2 pb-3">
          <li className="text-sm text-graphite">
            {org.canApprove
              ? 'Look at each build, then approve its exact digest.'
              : 'A publisher approves each exact digest.'}
          </li>
          {waiting.map((artifact) => (
            <li key={artifact.digest} className="grid gap-1 rounded-md bg-sunken px-3 py-2.5">
              <p className="flex items-baseline justify-between gap-2 text-sm">
                <Link
                  href={routes.build(org.slug, artifact.app, artifact.buildRunId)}
                  className="min-w-0 font-semibold hover:underline hover:underline-offset-4"
                >
                  {artifact.feature === null ? 'A feature' : featureName(artifact.feature)}{' '}
                  {artifact.version}
                </Link>
                <RelativeTime
                  value={artifact.createdAt}
                  className="shrink-0 text-xs text-graphite"
                />
              </p>
              <span className="text-xs text-graphite">
                in {artifact.app}, <Digest value={artifact.digest} copy={false} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

const BUILD_TONE: Record<BuildState, Tone> = {
  queued: 'busy',
  leased: 'busy',
  running: 'busy',
  succeeded: 'ok',
  failed: 'bad',
  expired: 'bad',
  cancelled: 'idle',
};

const BUILD_WORDS: Record<BuildState, string> = {
  queued: 'is waiting for a build worker',
  leased: 'is building',
  running: 'is building',
  succeeded: 'built',
  failed: 'failed to build',
  expired: 'expired before a worker finished it',
  cancelled: 'was cancelled',
};

export function RecentBuilds({ org }: { org: OrganizationOverview }) {
  return (
    <Panel title="Recent builds">
      {org.recentBuilds.length === 0 ? (
        <p className="pb-3 text-sm text-graphite">
          No builds yet. Start one from a feature’s draft.
        </p>
      ) : (
        <ul className="grid pb-2">
          {org.recentBuilds.map((build) => (
            <li key={build.id} className="border-b border-rule/70 last:border-b-0">
              <Link
                href={routes.build(org.slug, build.app, build.id)}
                className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2.5 py-2 text-sm hover:text-ink"
              >
                <StateDot tone={BUILD_TONE[build.state]} className="translate-y-[-1px]" />
                <span className="grid min-w-0 gap-0.5">
                  <span className="text-pretty">
                    <span className="font-semibold">
                      {build.feature === null ? 'A build' : featureName(build.feature)}
                      {build.revision !== null && `, draft ${build.revision}`}
                    </span>{' '}
                    {BUILD_WORDS[build.state]}
                  </span>
                  <span className="text-xs text-graphite">
                    {build.app}
                    {build.environment !== null && ` for ${build.environment}`},{' '}
                    <RelativeTime value={build.createdAt} />
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

export function RecentChanges({ org }: { org: OrganizationOverview }) {
  return (
    <Panel
      title="What changed lately"
      footer={
        <Link
          href={routes.audit(org.slug)}
          className="text-sm font-semibold underline decoration-rule-strong underline-offset-4 hover:decoration-ink"
        >
          Everything, in the audit log
        </Link>
      }
    >
      {org.activity.length === 0 ? (
        <p className="text-sm text-graphite">Nothing has changed yet.</p>
      ) : (
        <ol className="grid">
          {org.activity.slice(0, 8).map((event) => (
            <li
              key={event.id}
              className="grid gap-0.5 border-b border-rule/70 py-2 text-sm last:border-b-0"
            >
              <p className="text-pretty">
                {event.link === null ? (
                  event.sentence
                ) : (
                  <Link
                    href={event.link.href}
                    className="underline decoration-rule-strong underline-offset-4 hover:decoration-ink"
                  >
                    {event.sentence}
                  </Link>
                )}
              </p>
              {event.reason !== null && (
                <p className="text-xs text-pretty text-graphite">
                  They said: <q className="text-ink">{event.reason}</q>
                </p>
              )}
              <p className="text-xs text-graphite">
                {event.app !== null && (
                  <>
                    {event.app}
                    {event.environment !== null && `, ${event.environment}`}
                    {', '}
                  </>
                )}
                <RelativeTime value={event.createdAt} />
              </p>
            </li>
          ))}
        </ol>
      )}
    </Panel>
  );
}

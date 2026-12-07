import { Link } from '@inertiajs/react';
import { EyeOffIcon } from 'lucide-react';
import { Fragment } from 'react';

import { Digest, EmptyState, RelativeTime } from '@/components/common.tsx';
import { InstallStatePill, TechnicalDetails } from '@/components/status.tsx';
import { routes } from '@/lib/routes.ts';
import { tenantName } from '@/lib/vocabulary.ts';
import type { InstallState, TenantRef, UnreachableUi } from '@/types/index.ts';

/** One tenant's state of a feature in one environment (src/actions/feature_status.rs). */
export interface TenantStatus {
  environment: string;
  tenant: TenantRef;
  state: InstallState;
  /** Who turned it off (ADR-0043): the tenant in Studio, or your team. */
  turnedOffBy: 'tenant' | 'provider' | null;
  revision: { version: string; artifactDigest: string } | null;
  reason: string | null;
  waiting: { id: string; version: unknown; at: string } | null;
  carriedBy: number | null;
  observedGeneration: number | null;
  observedArtifact: string | null;
  changedAt: string | null;
  history: {
    version: string;
    artifactDigest: string;
    cause: string;
    enabled: boolean;
    request: string | null;
    at: string;
  }[];
  /** UI of the installed revision that never shows, for want of a permission or records. */
  unreachable: UnreachableUi[];
}

/** One plain line: what never shows, then what to do about it. */
function unreachableText(finding: UnreachableUi): string {
  const what = {
    slot: `Its panel in “${finding.label}” never shows`,
    region: `Its layout of “${finding.label}” never shows`,
    menu: `Its arrangement of “${finding.label}” never applies`,
    page: `Its page “${finding.label}” never opens${finding.navigation ? ', nor its menu link' : ''}`,
  }[finding.kind];
  return `${what}: ${finding.remedy.charAt(0).toLowerCase()}${finding.remedy.slice(1)}`;
}

const CAUSE_WORDS = {
  not_requested: 'not requested by the feature',
  not_granted: 'not granted',
} as const;

const CAUSES: Record<string, string> = {
  'installation.created': 'Installed by your team',
  'installation.updated': 'Moved by your team',
  'installation.disabled': 'Turned off by your team',
  'installation.enabled': 'Turned back on by your team',
  'studio.turned_off': 'Turned off by the tenant in Studio',
  'studio.turned_on': 'Turned back on by the tenant in Studio',
  'installation.rolled_back': 'Rolled back by your team',
  'studio.rolled_back': 'Restored by the tenant',
};

function cause(entry: TenantStatus['history'][number]): string {
  if (entry.request !== null && entry.cause === 'installation.created')
    return 'Published from a request';
  if (entry.request !== null && entry.cause === 'installation.updated')
    return 'Published from a request';
  return CAUSES[entry.cause] ?? entry.cause;
}

function nextStep(status: TenantStatus): string | null {
  switch (status.state) {
    case 'deploying':
      return status.reason ?? 'Waiting for a runtime to pick up the change.';
    case 'blocked':
      return status.reason ?? 'The guard rollout stopped it.';
    case 'turned_off':
      return status.turnedOffBy === 'tenant'
        ? 'Turned off by the tenant in Studio: their team doesn’t see it, and its records are kept.'
        : 'Installed but turned off: people don’t see it.';
    default: // live, not_installed
      return null;
  }
}

/**
 * Where a feature stands for each tenant: Live, Waiting for review, Deploying or Blocked, with
 * the request to review and the tenant's revision history.
 */
export function TenantStatusList({
  org,
  app,
  tenants,
}: {
  org: string;
  app: string;
  tenants: TenantStatus[];
}) {
  if (tenants.length === 0) {
    return (
      <EmptyState title="No tenant has this feature yet">
        Install it for a tenant from Tenants & installs, or offer it in Studio and approve their
        request.
      </EmptyState>
    );
  }
  return (
    <ul className="grid">
      {tenants.map((status) => {
        const step = nextStep(status);
        const waitingVersion =
          typeof status.waiting?.version === 'string' ? status.waiting.version : '';
        return (
          <li
            key={`${status.environment}:${status.tenant.externalId}`}
            className="grid gap-2 border-b border-rule/70 py-3.5 first:pt-0 last:border-b-0"
          >
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
              <p className="min-w-0">
                <span className="font-semibold">{tenantName(status.tenant)}</span>{' '}
                <span className="text-sm text-graphite">
                  in {status.environment}
                  {status.revision !== null && `, ${status.revision.version}`}
                </span>
              </p>
              <span className="flex flex-wrap items-center gap-1.5">
                {(status.state !== 'not_installed' || status.waiting === null) && (
                  <InstallStatePill state={status.state} />
                )}
                {status.waiting !== null && (
                  <Link
                    href={routes.review(org, app, status.environment, status.waiting.id)}
                    className="inline-flex items-center gap-1.5 rounded-full bg-drift-soft py-0.5 pr-2.5 pl-2 text-xs leading-5 font-semibold text-drift hover:underline hover:underline-offset-2"
                  >
                    Waiting for review{waitingVersion === '' ? '' : `: ${waitingVersion}`}
                  </Link>
                )}
              </span>
            </div>
            {(step !== null || status.changedAt !== null) && (
              <p className="text-sm text-pretty text-graphite">
                {step}
                {step !== null && status.changedAt !== null && ' '}
                {status.changedAt !== null && (
                  <span className="text-xs">
                    Changed <RelativeTime value={status.changedAt} />
                  </span>
                )}
              </p>
            )}
            {status.unreachable.map((finding) => (
              <p
                key={`${finding.kind}:${finding.id}`}
                className="flex items-start gap-1.5 text-sm text-pretty text-drift"
              >
                <EyeOffIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                {unreachableText(finding)}
              </p>
            ))}
            {status.history.length > 0 && (
              <TechnicalDetails label="History and details" className="text-xs">
                <ol
                  className="grid gap-1.5"
                  aria-label={`History for ${tenantName(status.tenant)}`}
                >
                  {status.history.map((entry) => (
                    <li
                      key={`${entry.at}:${entry.artifactDigest}`}
                      className="grid grid-cols-[5rem_minmax(0,1fr)_auto] items-baseline gap-3 text-xs"
                    >
                      <span className="font-mono font-semibold">{entry.version}</span>
                      <span>
                        {cause(entry)}
                        {!entry.enabled &&
                          entry.cause !== 'installation.disabled' &&
                          entry.cause !== 'studio.turned_off' &&
                          ' (off)'}
                        {entry.request !== null && (
                          <>
                            {', '}
                            <Link
                              href={routes.review(org, app, status.environment, entry.request)}
                              className="underline decoration-rule-strong underline-offset-2"
                            >
                              request
                            </Link>
                          </>
                        )}
                      </span>
                      <RelativeTime value={entry.at} className="text-graphite" />
                    </li>
                  ))}
                </ol>
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
                  <dt className="text-graphite">Desired artifact</dt>
                  <dd>
                    <Digest value={status.revision?.artifactDigest} />
                  </dd>
                  <dt className="text-graphite">Runtime serves</dt>
                  <dd>
                    <Digest value={status.observedArtifact ?? undefined} />
                  </dd>
                  <dt className="text-graphite">Carried by generation</dt>
                  <dd className="font-mono">{status.carriedBy ?? '—'}</dd>
                  <dt className="text-graphite">Acknowledged generation</dt>
                  <dd className="font-mono">{status.observedGeneration ?? '—'}</dd>
                  {status.unreachable.map((finding) => (
                    <Fragment key={`${finding.kind}:${finding.id}`}>
                      <dt className="text-graphite">Withheld {finding.kind}</dt>
                      <dd>
                        <span className="font-mono">{finding.id}</span> needs{' '}
                        {finding.missing.map((missing, index) => (
                          <span key={missing.permission}>
                            {index > 0 && ', '}
                            <span className="font-mono">{missing.permission}</span> (
                            {CAUSE_WORDS[missing.cause]})
                          </span>
                        ))}
                        {(finding.records ?? []).map((records, index) => (
                          <span key={`records:${records.collection}`}>
                            {(index > 0 || finding.missing.length > 0) && ', '}
                            {records.collectionGranted ? (
                              <>
                                <span className="font-mono">
                                  {records.operations.join(', ')}
                                </span>{' '}
                                on collection{' '}
                              </>
                            ) : (
                              'collection '
                            )}
                            <span className="font-mono">{records.collection}</span> (not granted)
                          </span>
                        ))}
                      </dd>
                    </Fragment>
                  ))}
                </dl>
              </TechnicalDetails>
            )}
          </li>
        );
      })}
    </ul>
  );
}

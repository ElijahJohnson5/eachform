import { Link } from '@inertiajs/react';
import { ArrowUpRightIcon, ShieldCheckIcon } from 'lucide-react';
import type { ReactNode } from 'react';

import {
  BuildStateBadge,
  Digest,
  EmptyState,
  GenerationSync,
  LeaseClock,
  PageHeader,
  RelativeTime,
  StateDot,
  StateLabel,
} from '@/components/common.tsx';
import type { Tone } from '@/components/common.tsx';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { plural, shortId } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import type { BuildState, Role } from '@/types/index.ts';

// Mirrors `ShowProps` in src/http/handlers/dashboard.rs (serde camelCase); tests/dashboard.rs
// asserts the wire shape.
interface Runtime {
  instanceId: string;
  state: 'active' | 'expired' | 'unknown' | 'error';
  activeGeneration: number | null;
  lastSeenAt: string;
  killSwitchEntries: number | null;
  errorCode: string | null;
}

interface EnvironmentOverview {
  name: string;
  isTest: boolean;
  leaseSeconds: number;
  activeContract: string | null;
  desired: { generation: number; issuedAt: string; notAfter: string } | null;
  pendingPublications: number;
  tenantCount: number;
  enabledInstallations: number;
  runtimes: Runtime[];
}

interface ApplicationOverview {
  slug: string;
  name: string;
  featureCount: number;
  environments: EnvironmentOverview[];
}

interface OrganizationOverview {
  slug: string;
  name: string;
  role: Role;
  canApprove: boolean;
  applications: ApplicationOverview[];
  awaitingApproval: {
    app: string;
    feature: string | null;
    version: string;
    digest: string;
    buildRunId: string;
    createdAt: string;
  }[];
  recentBuilds: {
    id: string;
    app: string;
    feature: string | null;
    revision: number | null;
    environment: string | null;
    state: BuildState;
    createdAt: string;
    finishedAt: string | null;
  }[];
  activity: {
    id: string;
    action: string;
    actor: string;
    app: string | null;
    environment: string | null;
    subjectType: string;
    reason: string | null;
    createdAt: string;
  }[];
}

interface Props {
  name: string;
  overview: OrganizationOverview[];
}

export default function Dashboard({ name, overview }: Props) {
  const awaiting = overview.reduce((sum, org) => sum + org.awaitingApproval.length, 0);
  return (
    <AppLayout title="Overview" crumbs={[{ label: 'Overview' }]}>
      <PageHeader
        title="Overview"
        description={`Signed in as ${name}. What each environment's runtimes run, what waits for a publisher, and what changed lately.`}
        meta={
          overview.length > 0 && (
            <>
              <span className="text-graphite">
                {plural(overview.length, 'organization')},{' '}
                {plural(
                  overview.reduce((sum, org) => sum + org.applications.length, 0),
                  'application',
                )}
              </span>
              {awaiting > 0 && (
                <StateLabel tone="busy">
                  {plural(awaiting, 'artifact')} awaiting approval
                </StateLabel>
              )}
            </>
          )
        }
      />

      {overview.length === 0 ? (
        <EmptyState title="You are not in an organization yet">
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
        <span className="flex size-7 items-center justify-center rounded-md bg-ink text-sm font-bold text-surface">
          {org.name.slice(0, 1).toUpperCase()}
        </span>
        <h2 id={`org-${org.slug}`} className="text-xl font-bold tracking-[-0.015em]">
          <Link href={routes.org(org.slug)} className="hover:underline hover:underline-offset-4">
            {org.name}
          </Link>
        </h2>
        <Badge variant="outline">{org.role}</Badge>
        <span className="ml-auto flex items-center gap-4 text-sm">
          <Link href={routes.members(org.slug)} className="text-graphite hover:text-ink">
            Members
          </Link>
          <Link href={routes.audit(org.slug)} className="text-graphite hover:text-ink">
            Audit log
          </Link>
        </span>
      </div>

      <div className="grid gap-4">
        <div className="grid min-w-0 content-start gap-4">
          {org.applications.length === 0 ? (
            <EmptyState
              title="No applications yet"
              action={
                <Link href={routes.org(org.slug)} className="text-sm font-semibold underline">
                  Register an application
                </Link>
              }
            >
              An application is the host product features are delivered into.
            </EmptyState>
          ) : (
            org.applications.map((app) => (
              <ApplicationPanel key={app.slug} org={org.slug} app={app} />
            ))
          )}
        </div>

        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-3">
          <AwaitingApproval org={org} />
          <RecentBuilds org={org} />
          <Activity org={org} />
        </div>
      </div>
    </section>
  );
}

/** The laggard: the lowest generation an active runtime runs (what every tenant is sure to have). */
function ackedGeneration(environment: EnvironmentOverview): number | null {
  const generations = environment.runtimes
    .map((runtime) => runtime.activeGeneration)
    .filter((generation): generation is number => generation !== null);
  return generations.length === 0 ? null : Math.min(...generations);
}

function environmentHealth(environment: EnvironmentOverview): { tone: Tone; label: string } {
  if (environment.desired === null) return { tone: 'idle', label: 'nothing published' };
  if (
    environment.runtimes.some(
      (runtime) => runtime.killSwitchEntries !== null && runtime.killSwitchEntries > 0,
    )
  )
    return { tone: 'bad', label: 'kill switch on' };
  if (environment.runtimes.some((runtime) => runtime.state === 'expired'))
    return { tone: 'bad', label: 'lease expired' };
  if (
    environment.runtimes.some((runtime) => runtime.state === 'error' || runtime.errorCode !== null)
  )
    return { tone: 'warn', label: 'runtime error' };
  if (environment.runtimes.length === 0) return { tone: 'idle', label: 'no runtime' };
  const acked = ackedGeneration(environment);
  if (acked === null || acked < environment.desired.generation)
    return { tone: 'warn', label: 'rolling out' };
  if (environment.pendingPublications > 0) return { tone: 'warn', label: 'publishing' };
  return { tone: 'ok', label: 'healthy' };
}

const RUNTIME_TONE: Record<Runtime['state'], Tone> = {
  active: 'ok',
  expired: 'bad',
  unknown: 'idle',
  error: 'warn',
};

function ApplicationPanel({ org, app }: { org: string; app: ApplicationOverview }) {
  return (
    <article className="min-w-0 rounded-lg border border-rule bg-surface">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-5 pt-4 pb-3">
        <h3 className="text-[1.05rem] font-bold">
          <Link
            href={routes.app(org, app.slug)}
            className="hover:underline hover:underline-offset-4"
          >
            {app.name}
          </Link>
        </h3>
        <code className="text-xs text-graphite">{app.slug}</code>
        <span className="ml-auto text-sm text-graphite">
          {plural(app.featureCount, 'feature')}, {plural(app.environments.length, 'environment')}
        </span>
      </header>
      {app.environments.length === 0 ? (
        <div className="px-5 pb-5">
          <EmptyState title="No environments yet">
            An owner creates one on the{' '}
            <Link href={routes.app(org, app.slug)} className="underline">
              application page
            </Link>
            .
          </EmptyState>
        </div>
      ) : (
        <div className="border-t border-rule px-5">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Environment</TableHead>
                <TableHead>Desired, acknowledged</TableHead>
                <TableHead>Runtimes</TableHead>
                <TableHead>Lease</TableHead>
                <TableHead>Contract</TableHead>
                <TableHead className="text-right">Installed</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {app.environments.map((environment) => {
                const health = environmentHealth(environment);
                return (
                  <TableRow key={environment.name}>
                    <TableCell>
                      <Link
                        href={routes.environment(org, app.slug, environment.name)}
                        className="group grid gap-0.5"
                      >
                        <span className="flex items-center gap-2 font-mono font-semibold group-hover:underline group-hover:underline-offset-4">
                          <StateDot tone={health.tone} />
                          {environment.name}
                          {environment.isTest && (
                            <span className="rounded-sm bg-dormant-soft px-1 font-sans text-[0.68rem] font-medium text-dormant">
                              test
                            </span>
                          )}
                        </span>
                        <span className="pl-4 text-xs text-graphite">{health.label}</span>
                      </Link>
                    </TableCell>
                    <TableCell>
                      <GenerationSync
                        desired={environment.desired?.generation}
                        acked={ackedGeneration(environment)}
                      />
                      {environment.pendingPublications > 0 && (
                        <span className="block text-xs text-drift">
                          {plural(environment.pendingPublications, 'change')} awaiting publication
                        </span>
                      )}
                    </TableCell>
                    <TableCell>
                      <RuntimeDots runtimes={environment.runtimes} />
                    </TableCell>
                    <TableCell>
                      {environment.desired === null ? (
                        <span className="text-graphite">—</span>
                      ) : (
                        <LeaseClock
                          issuedAt={environment.desired.issuedAt}
                          notAfter={environment.desired.notAfter}
                        />
                      )}
                    </TableCell>
                    <TableCell>
                      {environment.activeContract === null ? (
                        <Link
                          href={routes.contracts(org, app.slug, environment.name)}
                          className="text-sm text-drift underline decoration-drift/40 underline-offset-4"
                        >
                          none active
                        </Link>
                      ) : (
                        <Digest value={environment.activeContract} copy={false} />
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <Link
                        href={routes.installations(org, app.slug, environment.name)}
                        className="whitespace-nowrap hover:underline hover:underline-offset-4"
                      >
                        <span className="font-semibold">{environment.enabledInstallations}</span>
                        <span className="text-graphite">
                          {' '}
                          for {plural(environment.tenantCount, 'tenant')}
                        </span>
                      </Link>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </article>
  );
}

function RuntimeDots({ runtimes }: { runtimes: Runtime[] }) {
  if (runtimes.length === 0) return <span className="text-sm text-graphite">none connected</span>;
  const active = runtimes.filter((runtime) => runtime.state === 'active').length;
  const killed = runtimes.filter(
    (runtime) => runtime.killSwitchEntries !== null && runtime.killSwitchEntries > 0,
  ).length;
  return (
    <span className="grid gap-1">
      <span className="flex flex-wrap items-center gap-1" aria-hidden>
        {runtimes.slice(0, 12).map((runtime) => (
          <span
            key={runtime.instanceId}
            title={`${runtime.instanceId}: ${runtime.state}, generation ${runtime.activeGeneration ?? '—'}`}
          >
            <StateDot tone={RUNTIME_TONE[runtime.state]} className="size-2.5 rounded-[3px]" />
          </span>
        ))}
      </span>
      <span className="text-xs whitespace-nowrap text-graphite">
        {active} of {runtimes.length} active
        {killed > 0 && <span className="font-semibold text-halted">, {killed} kill switch</span>}
      </span>
    </span>
  );
}

function SideList({
  title,
  count,
  children,
  tone = 'plain',
}: {
  title: string;
  count?: number;
  children: ReactNode;
  tone?: 'plain' | 'seal';
}) {
  return (
    <section
      className={
        tone === 'seal'
          ? 'rounded-lg border border-seal/30 bg-seal-soft/50 p-4'
          : 'rounded-lg border border-rule bg-surface p-4'
      }
    >
      <h3 className="mb-2 flex items-center gap-2 text-sm font-bold">
        {title}
        {count !== undefined && count > 0 && (
          <span className="rounded-sm bg-ink px-1.5 text-xs leading-5 font-semibold text-surface">
            {count}
          </span>
        )}
      </h3>
      {children}
    </section>
  );
}

function AwaitingApproval({ org }: { org: OrganizationOverview }) {
  if (org.awaitingApproval.length === 0) {
    return (
      <SideList title="Waiting for approval">
        <p className="text-sm text-graphite">Every built artifact has been approved.</p>
      </SideList>
    );
  }
  return (
    <SideList title="Waiting for approval" count={org.awaitingApproval.length} tone="seal">
      <p className="mb-3 text-xs text-graphite">
        {org.canApprove
          ? 'Review the build, then approve the exact digest.'
          : 'A publisher approves each exact digest.'}
      </p>
      <ul className="grid gap-2">
        {org.awaitingApproval.map((artifact) => (
          <li
            key={artifact.digest}
            className="grid gap-1.5 rounded-md border border-rule bg-surface px-3 py-2.5"
          >
            <div className="flex items-baseline justify-between gap-2">
              <span className="min-w-0 truncate font-semibold">
                {artifact.feature ?? 'feature'}{' '}
                <span className="font-mono text-graphite">{artifact.version}</span>
              </span>
              <RelativeTime value={artifact.createdAt} className="text-xs text-graphite" />
            </div>
            <div className="flex items-center justify-between gap-2">
              <Digest value={artifact.digest} />
              <Link
                href={routes.build(org.slug, artifact.app, artifact.buildRunId)}
                className="inline-flex items-center gap-1 text-sm font-semibold text-seal-ink hover:underline hover:underline-offset-4"
              >
                <ShieldCheckIcon className="size-3.5" aria-hidden />
                Review
              </Link>
            </div>
          </li>
        ))}
      </ul>
    </SideList>
  );
}

function RecentBuilds({ org }: { org: OrganizationOverview }) {
  return (
    <SideList title="Recent builds">
      {org.recentBuilds.length === 0 ? (
        <p className="text-sm text-graphite">No builds yet. Start one from a feature draft.</p>
      ) : (
        <ul className="-mx-1 grid">
          {org.recentBuilds.map((build) => (
            <li key={build.id}>
              <Link
                href={routes.build(org.slug, build.app, build.id)}
                className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 rounded-md px-1 py-1.5 hover:bg-sunken"
              >
                <BuildStateBadge state={build.state} />
                <span className="grid min-w-0">
                  <span className="truncate text-sm font-semibold">{build.feature ?? 'build'}</span>
                  <span className="truncate text-xs text-graphite">
                    {build.revision !== null && (
                      <span className="font-mono">r{build.revision}</span>
                    )}
                    {build.environment !== null && ` for ${build.environment}`}
                    {', '}
                    <span className="font-mono">{shortId(build.id)}</span>
                  </span>
                </span>
                <RelativeTime value={build.createdAt} className="text-xs text-graphite" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </SideList>
  );
}

function Activity({ org }: { org: OrganizationOverview }) {
  return (
    <SideList title="Activity">
      {org.activity.length === 0 ? (
        <p className="text-sm text-graphite">Nothing has changed yet.</p>
      ) : (
        <ol className="grid gap-2.5">
          {org.activity.slice(0, 8).map((event) => (
            <li key={event.id} className="grid gap-0.5 border-l-2 border-rule pl-3 text-sm">
              <span className="flex items-baseline justify-between gap-2">
                <code className="min-w-0 truncate text-[0.8rem]">{event.action}</code>
                <RelativeTime value={event.createdAt} className="text-xs text-graphite" />
              </span>
              <span className="text-xs text-graphite">
                {event.actor}
                {event.app !== null && (
                  <>
                    {' in '}
                    {event.app}
                    {event.environment !== null && `/${event.environment}`}
                  </>
                )}
              </span>
            </li>
          ))}
        </ol>
      )}
      <Link
        href={routes.audit(org.slug)}
        className="mt-3 inline-flex items-center gap-1 text-sm font-semibold hover:underline hover:underline-offset-4"
      >
        Full audit log <ArrowUpRightIcon className="size-3.5" aria-hidden />
      </Link>
    </SideList>
  );
}

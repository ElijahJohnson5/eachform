import { Link } from '@inertiajs/react';

import type { Tone } from '@/components/common.tsx';
import { StatusPill, TechnicalDetails } from '@/components/status.tsx';
import { plural } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';

/** An environment at a glance (src/http/handlers/dashboard.rs `EnvironmentOverview`). */
export interface EnvironmentHealth {
  name: string;
  isTest: boolean;
  leaseSeconds: number;
  activeContract: string | null;
  desired: { generation: number; issuedAt: string; notAfter: string } | null;
  pendingPublications: number;
  tenantCount: number;
  enabledInstallations: number;
  runtimes: {
    instanceId: string;
    state: 'active' | 'expired' | 'unknown' | 'error';
    activeGeneration: number | null;
    lastSeenAt: string;
    killSwitchEntries: number | null;
    errorCode: string | null;
  }[];
}

/** One plain sentence about whether tenants get what was published. */
export function healthOf(environment: EnvironmentHealth): {
  tone: Tone;
  label: string;
  sentence: string;
} {
  const { runtimes, desired } = environment;
  if (environment.activeContract === null) {
    return {
      tone: 'idle',
      label: 'Not set up',
      sentence: 'Your app hasn’t uploaded a contract here yet, so features can’t be built for it.',
    };
  }
  if (desired === null) {
    return {
      tone: 'idle',
      label: 'Nothing published',
      sentence: 'No tenant has a feature here yet.',
    };
  }
  if (runtimes.length === 0) {
    return {
      tone: 'warn',
      label: 'No runtime',
      sentence: 'No runtime has connected, so tenants don’t see their features yet.',
    };
  }
  if (runtimes.some((runtime) => (runtime.killSwitchEntries ?? 0) > 0)) {
    return {
      tone: 'bad',
      label: 'Kill switch on',
      sentence: 'Some features are switched off by the kill switch.',
    };
  }
  if (runtimes.some((runtime) => runtime.state === 'expired')) {
    return {
      tone: 'bad',
      label: 'Lease expired',
      sentence: 'A runtime’s lease ran out: it stopped serving features until it syncs again.',
    };
  }
  if (runtimes.some((runtime) => runtime.state === 'error' || runtime.errorCode !== null)) {
    return {
      tone: 'bad',
      label: 'Runtime error',
      sentence: 'A runtime reports an error; tenants keep what it ran before.',
    };
  }
  const behind = runtimes.filter(
    (runtime) => runtime.activeGeneration === null || runtime.activeGeneration < desired.generation,
  ).length;
  if (behind > 0) {
    return {
      tone: 'busy',
      label: 'Deploying',
      sentence: `${behind === runtimes.length ? 'Runtimes are' : `${behind} of ${runtimes.length} runtimes are`} picking up the latest changes.`,
    };
  }
  return {
    tone: 'ok',
    label: 'Up to date',
    sentence: 'Every runtime serves the latest published changes.',
  };
}

/** Each environment as a row: is it healthy, how many tenants it serves, and where to look. */
export function EnvironmentHealthList({
  org,
  app,
  environments,
}: {
  org: string;
  app: string;
  environments: EnvironmentHealth[];
}) {
  return (
    <ul className="grid">
      {environments.map((environment) => {
        const health = healthOf(environment);
        const acked = environment.runtimes
          .map((runtime) => runtime.activeGeneration)
          .filter((generation): generation is number => generation !== null);
        return (
          <li
            key={environment.name}
            className="grid gap-1.5 border-b border-rule/70 py-3 first:pt-0 last:border-b-0"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Link
                href={routes.environment(org, app, environment.name)}
                className="font-semibold hover:underline hover:underline-offset-4"
              >
                {environment.name}
                {environment.isTest && (
                  <span className="ml-1.5 text-xs font-normal text-graphite">test</span>
                )}
              </Link>
              <StatusPill tone={health.tone}>{health.label}</StatusPill>
            </div>
            <p className="text-sm text-pretty text-graphite">{health.sentence}</p>
            <p className="text-xs text-graphite">
              {plural(environment.tenantCount, 'tenant')},{' '}
              {plural(environment.enabledInstallations, 'live install')},{' '}
              {plural(environment.runtimes.length, 'runtime')}
            </p>
            <TechnicalDetails className="text-xs">
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
                <dt className="text-graphite">Desired generation</dt>
                <dd className="font-mono">{environment.desired?.generation ?? '—'}</dd>
                <dt className="text-graphite">Oldest acknowledged</dt>
                <dd className="font-mono">{acked.length === 0 ? '—' : Math.min(...acked)}</dd>
                <dt className="text-graphite">Active contract</dt>
                <dd className="truncate font-mono">
                  {environment.activeContract?.slice(0, 19) ?? '—'}
                </dd>
              </dl>
            </TechnicalDetails>
          </li>
        );
      })}
    </ul>
  );
}

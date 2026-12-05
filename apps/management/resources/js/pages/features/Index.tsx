import { Link } from '@inertiajs/react';

import { EmptyState, PageHeader, RelativeTime, Section } from '@/components/common.tsx';
import { DraftUpload } from '@/components/draft-upload.tsx';
import { StatusPill } from '@/components/status.tsx';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { routes } from '@/lib/routes.ts';
import { featureName, madeBy } from '@/lib/vocabulary.ts';
import type { AppRef, OrgContext, TenantRef } from '@/types/index.ts';

/** A feature with its tenants' states counted (src/actions/feature_status.rs `FeatureSummary`). */
interface FeatureSummary {
  slug: string;
  /** A tenant's own feature (ADR-0030): the name its tenant gave it, and that tenant. */
  name: string | null;
  madeBy: TenantRef | null;
  latestVersion: string | null;
  live: number;
  deploying: number;
  blocked: number;
  turnedOff: number;
  waiting: number;
  environments: string[];
  createdAt: string;
}

interface Props {
  org: OrgContext;
  app: AppRef;
  features: FeatureSummary[];
}

function Counts({ feature }: { feature: FeatureSummary }) {
  const counts = [
    { n: feature.waiting, label: 'waiting for review', tone: 'warn' as const },
    { n: feature.blocked, label: 'blocked', tone: 'bad' as const },
    { n: feature.deploying, label: 'deploying', tone: 'busy' as const },
    { n: feature.live, label: 'live', tone: 'ok' as const },
  ].filter((count) => count.n > 0);
  if (counts.length === 0) {
    return <span className="text-sm text-graphite">No tenant has it yet</span>;
  }
  return (
    <span className="flex flex-wrap gap-1.5">
      {counts.map((count) => (
        <StatusPill key={count.label} tone={count.tone}>
          {count.n} {count.label}
        </StatusPill>
      ))}
    </span>
  );
}

export default function Index({ org, app, features }: Props) {
  return (
    <AppLayout org={org} app={app} title="Features" crumbs={[{ label: 'Features' }]}>
      <PageHeader
        title="Features"
        description="What you built for your tenants, what tenants made for themselves in Studio, and where each one stands. Open a feature to see every tenant and its history."
      />
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <Section title="Your features">
          {features.length === 0 ? (
            <EmptyState title="No features yet">
              A feature appears when you push its first draft with{' '}
              <code>eachform feature push</code> or upload one here.
            </EmptyState>
          ) : (
            <ul className="grid">
              {features.map((feature) => (
                <li
                  key={feature.slug}
                  className="grid gap-2 border-b border-rule/70 py-3 first:pt-0 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
                >
                  <div className="grid min-w-0 gap-0.5">
                    <Link
                      href={routes.feature(org.slug, app.slug, feature.slug)}
                      className="font-semibold hover:underline hover:underline-offset-4"
                    >
                      {featureName(feature.slug, feature.name)}
                    </Link>
                    <p className="text-xs text-graphite">
                      {feature.madeBy !== null && (
                        <span className="font-medium text-ink">{madeBy(feature.madeBy)} · </span>
                      )}
                      {feature.latestVersion === null
                        ? 'Not built yet'
                        : `Newest version ${feature.latestVersion}`}
                      , created <RelativeTime value={feature.createdAt} />
                    </p>
                  </div>
                  <Counts feature={feature} />
                </li>
              ))}
            </ul>
          )}
        </Section>
        {org.can.pushDrafts && (
          <Section
            title="Upload a feature"
            description="Creates the feature with its first draft, or adds a revision to one you have."
          >
            <DraftUpload org={org.slug} app={app.slug} />
          </Section>
        )}
      </div>
    </AppLayout>
  );
}

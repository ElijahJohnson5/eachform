import { Link, router } from '@inertiajs/react';
import { cn } from 'cn';
import { useState } from 'react';

import { ActivityFeed } from '@/components/activity-feed.tsx';
import { EmptyState, PageHeader, Section } from '@/components/common.tsx';
import { Button } from '@/components/ui/button';
import { fieldClass } from '@/components/ui/input';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { routes } from '@/lib/routes.ts';
import { featureName, tenantName } from '@/lib/vocabulary.ts';
import type { ActivityEntry, AppRef, OrgContext, TenantRef } from '@/types/index.ts';

interface ActivityFilters {
  tenant: string | null;
  feature: string | null;
  outcome: string | null;
  decided: string | null;
}

interface Props {
  org: OrgContext;
  app: AppRef;
  activity: ActivityEntry[];
  filters: ActivityFilters;
  options: { tenants: TenantRef[]; features: string[] };
}

const OUTCOME_OPTIONS: [string, string][] = [
  ['permit', 'Published or approved'],
  ['review', 'Sent to review'],
  ['deny', 'Refused'],
];

const DECIDED_OPTIONS: [string, string][] = [
  ['policy', 'Your publish policy'],
  ['provider', 'Your team'],
];

function Filter({
  id,
  label,
  value,
  any,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string | null;
  any: string;
  options: [string, string][];
  onChange: (value: string | null) => void;
}) {
  return (
    <div className="grid gap-1">
      <label htmlFor={id} className="text-xs font-semibold text-graphite">
        {label}
      </label>
      <select
        id={id}
        value={value ?? ''}
        onChange={(event) => onChange(event.target.value === '' ? null : event.target.value)}
        className={cn(fieldClass, 'h-8 px-2')}
      >
        <option value="">{any}</option>
        {options.map(([optionValue, optionLabel]) => (
          <option key={optionValue} value={optionValue}>
            {optionLabel}
          </option>
        ))}
      </select>
    </div>
  );
}

export default function Index({ org, app, activity, filters, options }: Props) {
  const [loading, setLoading] = useState(false);
  const filtered = Object.values(filters).some((value) => value !== null);
  const apply = (next: ActivityFilters) => {
    const query = Object.fromEntries(
      Object.entries(next).filter((entry): entry is [string, string] => entry[1] !== null),
    );
    router.get(routes.activity(org.slug, app.slug), query, {
      preserveScroll: true,
      preserveState: true,
      replace: true,
      onStart: () => setLoading(true),
      onFinish: () => setLoading(false),
    });
  };
  const set = (key: keyof ActivityFilters) => (value: string | null) =>
    apply({ ...filters, [key]: value });

  return (
    <AppLayout org={org} app={app} title="Activity" crumbs={[{ label: 'Activity' }]}>
      <PageHeader
        title="Activity"
        description={
          <>
            What your tenants published and asked for, and what your publish policy and your team
            decided, newest first. Every change to your organization, with who made it, is in the{' '}
            <Link
              href={routes.audit(org.slug)}
              className="underline decoration-rule-strong underline-offset-4"
            >
              audit log
            </Link>
            .
          </>
        }
      />

      <search
        aria-label="Filter activity"
        className="grid grid-cols-2 items-end gap-3 md:grid-cols-[repeat(4,minmax(0,1fr))_auto]"
      >
        <Filter
          id="filter-tenant"
          label="Tenant"
          value={filters.tenant}
          any="All tenants"
          options={options.tenants.map((tenant) => [tenant.externalId, tenantName(tenant)])}
          onChange={set('tenant')}
        />
        <Filter
          id="filter-feature"
          label="Feature"
          value={filters.feature}
          any="All features"
          options={options.features.map((slug) => [slug, featureName(slug)])}
          onChange={set('feature')}
        />
        <Filter
          id="filter-outcome"
          label="Outcome"
          value={filters.outcome}
          any="Any outcome"
          options={OUTCOME_OPTIONS}
          onChange={set('outcome')}
        />
        <Filter
          id="filter-decided"
          label="Decided by"
          value={filters.decided}
          any="Anyone"
          options={DECIDED_OPTIONS}
          onChange={set('decided')}
        />
        {filtered && (
          <Button
            type="button"
            variant="ghost"
            className="col-span-2 justify-self-start md:col-span-1"
            onClick={() => apply({ tenant: null, feature: null, outcome: null, decided: null })}
          >
            Clear filters
          </Button>
        )}
      </search>

      <Section
        title={
          filtered
            ? 'Matching events'
            : activity.length >= 100
              ? 'The latest 100 events'
              : 'All events'
        }
        description={
          filters.outcome !== null || filters.decided !== null
            ? 'Only decisions: installs your team made by hand have no outcome to filter by.'
            : undefined
        }
      >
        <p className="sr-only" aria-live="polite">
          {loading ? 'Loading…' : `${activity.length} events shown`}
        </p>
        <div aria-busy={loading} className={cn('transition-opacity', loading && 'opacity-50')}>
          {filtered && activity.length === 0 ? (
            <EmptyState title="Nothing matches these filters">
              Try fewer filters, or clear them to see everything.
            </EmptyState>
          ) : (
            <ActivityFeed org={org.slug} app={app.slug} entries={activity} />
          )}
        </div>
      </Section>
    </AppLayout>
  );
}

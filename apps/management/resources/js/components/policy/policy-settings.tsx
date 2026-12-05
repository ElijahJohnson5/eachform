import { cn } from 'cn';
import type { ReactNode } from 'react';

import { Input } from '@/components/ui/input';
import { scopeOf, tenantScope } from '@/lib/policy.ts';
import type { PolicyLimits, PublishPolicy } from '@/lib/policy.ts';
import { tenantName } from '@/lib/vocabulary.ts';
import type { TenantRef } from '@/types/index.ts';

function Choice({
  name,
  value,
  checked,
  disabled,
  onChange,
  title,
  children,
}: {
  name: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  onChange: () => void;
  title: string;
  children?: ReactNode;
}) {
  return (
    <label
      className={cn(
        'grid grid-cols-[1rem_minmax(0,1fr)] items-start gap-x-2.5 gap-y-0.5 rounded-md border px-3 py-2.5 has-focus-visible:ring-3 has-focus-visible:ring-seal/30',
        checked ? 'border-ink bg-surface' : 'border-rule bg-surface',
        disabled ? 'cursor-default' : 'cursor-pointer hover:border-rule-strong',
      )}
    >
      <input
        type="radio"
        name={name}
        value={value}
        checked={checked}
        disabled={disabled && !checked}
        onChange={onChange}
        className="mt-1 size-3.5 accent-[var(--ink)]"
      />
      <span className="font-semibold">{title}</span>
      {children !== undefined && (
        <span className="col-start-2 text-sm text-pretty text-graphite">{children}</span>
      )}
    </label>
  );
}

const LIMITS: { key: keyof PolicyLimits; before: string; after: string; max: number }[] = [
  {
    key: 'pagesPerTenant',
    before: 'Each tenant can have at most',
    after: 'pages across its features.',
    max: 10_000,
  },
  {
    key: 'collectionsPerTenant',
    before: 'Each tenant can keep at most',
    after: 'kinds of records across its features.',
    max: 10_000,
  },
  {
    key: 'autoPublishesPerHour',
    before: 'At most',
    after: 'automatic publications per tenant an hour; after that, changes wait for review.',
    max: 10_000,
  },
];

/** The caps, as sentences with a number in them. Going past a page or record cap is refused. */
export function LimitsFields({
  draft,
  editable,
  onChange,
}: {
  draft: PublishPolicy;
  editable: boolean;
  onChange: (limits: PolicyLimits) => void;
}) {
  return (
    <ul className="grid gap-3">
      {LIMITS.map(({ key, before, after, max }) => (
        <li key={key} className="text-[0.95rem] leading-8 text-pretty">
          <label>
            {before}{' '}
            {editable ? (
              <Input
                type="number"
                inputMode="numeric"
                min={0}
                max={max}
                value={draft.limits[key]}
                onChange={(event) => {
                  const value = Math.max(0, Math.min(max, Number(event.target.value) || 0));
                  onChange({ ...draft.limits, [key]: Math.round(value) });
                }}
                className="inline-block h-7 w-20 text-center font-semibold tabular-nums"
              />
            ) : (
              <strong className="tabular-nums">{draft.limits[key]}</strong>
            )}{' '}
            {after}
          </label>
        </li>
      ))}
    </ul>
  );
}

/** Which tenants' changes the policy may publish automatically; the rest always wait. */
export function TenantScopeFields({
  draft,
  tenants,
  editable,
  onChange,
}: {
  draft: PublishPolicy;
  tenants: TenantRef[];
  editable: boolean;
  onChange: (next: PublishPolicy['tenants']) => void;
}) {
  const scope = tenantScope(draft.tenants.autoPublish);
  const set = (mode: 'all' | 'only' | 'except', ids: string[]) =>
    onChange({ autoPublish: scopeOf(mode, ids) });
  const known = new Set(tenants.map((tenant) => tenant.externalId));
  const listed = [
    ...tenants,
    ...scope.tenants
      .filter((id) => !known.has(id))
      .map((id) => ({ externalId: id, name: null as string | null })),
  ];
  return (
    <div className="grid gap-3">
      <fieldset className="grid gap-2">
        <legend className="sr-only">Who the policy publishes for</legend>
        <Choice
          name="scope"
          value="all"
          checked={scope.mode === 'all'}
          disabled={!editable}
          onChange={() => set('all', [])}
          title="Every tenant"
        />
        <Choice
          name="scope"
          value="only"
          checked={scope.mode === 'only'}
          disabled={!editable}
          onChange={() => set('only', scope.mode === 'all' ? [] : scope.tenants)}
          title="Only the tenants I choose"
        >
          Try automatic publishing with a few tenants first.
        </Choice>
        <Choice
          name="scope"
          value="except"
          checked={scope.mode === 'except'}
          disabled={!editable}
          onChange={() => set('except', scope.mode === 'all' ? [] : scope.tenants)}
          title="Every tenant except the ones I choose"
        />
      </fieldset>
      {scope.mode !== 'all' && (
        <fieldset className="grid gap-1.5 rounded-md bg-sunken p-3">
          <legend className="mb-1.5 text-sm font-semibold">
            {scope.mode === 'only' ? 'Publish automatically for' : 'Always review for'}
          </legend>
          {listed.length === 0 ? (
            <p className="text-sm text-graphite">No tenants are mapped in this environment yet.</p>
          ) : (
            listed.map((tenant) => {
              const checked = scope.tenants.includes(tenant.externalId);
              return (
                <label key={tenant.externalId} className="flex items-center gap-2.5 text-sm">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!editable}
                    onChange={() =>
                      set(
                        scope.mode,
                        checked
                          ? scope.tenants.filter((id) => id !== tenant.externalId)
                          : [...scope.tenants, tenant.externalId],
                      )
                    }
                    className="size-3.5 accent-[var(--ink)]"
                  />
                  <span className="font-medium">{tenantName(tenant)}</span>
                  {tenant.name !== null && (
                    <code className="text-xs text-graphite">{tenant.externalId}</code>
                  )}
                  {!known.has(tenant.externalId) && (
                    <span className="text-xs text-drift">not mapped here</span>
                  )}
                </label>
              );
            })
          )}
          {scope.mode === 'only' && scope.tenants.length === 0 && (
            <p className="text-sm text-drift">
              No tenant is chosen, so nothing is published automatically.
            </p>
          )}
        </fieldset>
      )}
    </div>
  );
}

/** What Studio previews show tenant admins while they edit. */
export function PreviewDataFields({
  draft,
  editable,
  onChange,
}: {
  draft: PublishPolicy;
  editable: boolean;
  onChange: (data: 'live-read-only' | 'synthetic') => void;
}) {
  const data = draft.preview?.data ?? 'live-read-only';
  return (
    <fieldset className="grid gap-2">
      <legend className="sr-only">Preview data</legend>
      <Choice
        name="preview"
        value="live-read-only"
        checked={data === 'live-read-only'}
        disabled={!editable}
        onChange={() => onChange('live-read-only')}
        title="Their own data, read-only (recommended)"
      >
        Previews show the admin’s real records, read by your app with their own access. Nothing can
        be changed from a preview, and the data never reaches Eachform or the model.
      </Choice>
      <Choice
        name="preview"
        value="synthetic"
        checked={data === 'synthetic'}
        disabled={!editable}
        onChange={() => onChange('synthetic')}
        title="Sample data"
      >
        Previews show the sample data you provide with each feature, never a tenant’s records.
      </Choice>
    </fieldset>
  );
}

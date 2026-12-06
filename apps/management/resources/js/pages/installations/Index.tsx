import { Link, usePoll } from '@inertiajs/react';

import { EmptyState, PageHeader, StateLabel } from '@/components/common.tsx';
import { InstallDialog } from '@/components/install-dialog.tsx';
import type { Installable } from '@/components/install-dialog.tsx';
import { InstallCell, installState } from '@/components/installations/install-cell.tsx';
import type { Cell } from '@/components/installations/install-cell.tsx';
import { TenantName } from '@/components/installations/tenant-name.tsx';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { plural } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import { featureName, madeBy, tenantName } from '@/lib/vocabulary.ts';
import type {
  AppRef,
  EnvironmentRef,
  ExternalTenant,
  OrgContext,
  TenantRef,
  Vocabulary,
} from '@/types/index.ts';

interface Props {
  org: OrgContext;
  app: AppRef;
  environment: EnvironmentRef;
  tenants: ExternalTenant[];
  /** `name` and `madeBy` are set for a feature a tenant made in Studio (ADR-0033). */
  features: {
    slug: string;
    name: string | null;
    madeBy: TenantRef | null;
    installable: Installable[];
  }[];
  installations: Cell[];
  desiredGeneration: number | null;
  pendingPublications: number;
  vocabulary: Vocabulary;
}

type Feature = Props['features'][number];

function nameOf(tenant: ExternalTenant): string {
  return tenantName({ externalId: tenant.external_id, name: tenant.name });
}

/** One tenant-feature pair: the installation, or what can be installed there. */
function Slot({
  org,
  app,
  env,
  tenant,
  feature,
  cell,
  vocabulary,
}: {
  org: OrgContext;
  app: AppRef;
  env: string;
  tenant: ExternalTenant;
  feature: Feature;
  cell: Cell | undefined;
  vocabulary: Vocabulary;
}) {
  const action = routes.installation(org.slug, app.slug, env, tenant.external_id, feature.slug);
  if (cell !== undefined) {
    return (
      <InstallCell
        cell={cell}
        tenant={nameOf(tenant)}
        feature={featureName(feature.slug, feature.name)}
        action={action}
        canInstall={org.can.install}
        installable={feature.installable}
        vocabulary={vocabulary}
        tenantMade={feature.madeBy !== null}
      />
    );
  }
  if (feature.madeBy !== null) {
    // Its tenant publishes it from Studio; nobody else can have it.
    const own = feature.madeBy.externalId === tenant.external_id;
    return (
      <StateLabel tone="idle" className="font-normal text-graphite">
        {own ? 'Not published yet' : `Only ${tenantName(feature.madeBy)} uses it`}
      </StateLabel>
    );
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <StateLabel tone="idle" className="font-normal text-graphite">
        Not installed
      </StateLabel>
      {org.can.install && (
        <InstallDialog
          action={action}
          tenant={nameOf(tenant)}
          feature={featureName(feature.slug, feature.name)}
          installable={feature.installable}
          vocabulary={vocabulary}
          label={feature.installable.length === 0 ? 'Nothing approved yet' : 'Install'}
        />
      )}
    </div>
  );
}

function featureNote(feature: Feature): string {
  if (feature.madeBy !== null) return `${madeBy(feature.madeBy)} in Studio`;
  return feature.installable.length === 0
    ? 'No approved revision yet'
    : `${plural(feature.installable.length, 'approved revision')} to install`;
}

export default function Index({
  org,
  app,
  environment,
  tenants,
  features,
  installations,
  desiredGeneration,
  pendingPublications,
  vocabulary,
}: Props) {
  usePoll(15_000, { only: ['installations', 'desiredGeneration', 'pendingPublications'] });
  const env = environment.name;
  const cellOf = (tenant: string, feature: string) =>
    installations.find((cell) => cell.tenant === tenant && cell.feature === feature);
  const live = installations.filter((cell) => installState(cell).label === 'Live').length;

  return (
    <AppLayout
      org={org}
      app={app}
      environment={environment}
      title="Tenants & installs"
      crumbs={[{ label: 'Tenants & installs' }]}
    >
      <PageHeader
        title="Tenants & installs"
        description={
          <>
            What each tenant runs in {env}, feature by feature, and whether your runtimes have it
            yet. Every change goes out as a new signed generation.
          </>
        }
        meta={
          <>
            <span data-testid="desired-generation">
              {desiredGeneration === null
                ? 'Nothing is published here yet.'
                : `Runtimes should run generation ${desiredGeneration}.`}
            </span>
            {pendingPublications > 0 && (
              <span className="font-semibold text-drift">
                {plural(pendingPublications, 'change')} waiting to be published.
              </span>
            )}
            <span className="text-graphite">
              {plural(live, 'installation')} live across {plural(tenants.length, 'tenant')}
            </span>
          </>
        }
      />
      {tenants.length === 0 || features.length === 0 ? (
        <EmptyState
          title={tenants.length === 0 ? 'No tenants mapped yet' : 'No features yet'}
          action={
            tenants.length === 0 ? (
              <Link
                href={routes.environment(org.slug, app.slug, env)}
                className="text-sm font-semibold underline underline-offset-4"
              >
                Map a tenant on the environment page
              </Link>
            ) : undefined
          }
        >
          {tenants.length === 0
            ? 'Features are installed only for tenants you map explicitly.'
            : 'Push and build a feature first; approved revisions can be installed here.'}
        </EmptyState>
      ) : (
        <>
          <div className="hidden overflow-x-auto rounded-lg border border-rule bg-surface md:block">
            <table className="w-full border-collapse text-sm">
              <caption className="sr-only">
                Installations in {env}: one row per tenant, one column per feature
              </caption>
              <thead>
                <tr className="border-b border-rule">
                  <th
                    scope="col"
                    className="w-52 px-5 py-3 text-left text-xs font-semibold text-graphite"
                  >
                    Tenant
                  </th>
                  {features.map((feature) => (
                    <th
                      key={feature.slug}
                      scope="col"
                      className="border-l border-rule px-5 py-3 text-left font-normal"
                    >
                      <Link
                        href={routes.feature(org.slug, app.slug, feature.slug)}
                        className="font-semibold hover:underline hover:underline-offset-4"
                      >
                        {featureName(feature.slug, feature.name)}
                      </Link>
                      <span className="block text-xs text-graphite">{featureNote(feature)}</span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tenants.map((tenant) => (
                  <tr key={tenant.id} className="border-b border-rule last:border-0">
                    <th scope="row" className="px-5 py-4 text-left align-top font-normal">
                      <TenantName
                        tenant={tenant}
                        action={routes.tenantName(org.slug, app.slug, env, tenant.external_id)}
                        canRename={org.can.install}
                      />
                    </th>
                    {features.map((feature) => (
                      <td
                        key={feature.slug}
                        className="min-w-72 border-l border-rule px-5 py-4 align-top"
                      >
                        <Slot
                          org={org}
                          app={app}
                          env={env}
                          tenant={tenant}
                          feature={feature}
                          cell={cellOf(tenant.external_id, feature.slug)}
                          vocabulary={vocabulary}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Narrow screens: one card per tenant, features stacked. */}
          <ul className="grid gap-4 md:hidden" aria-label={`Installations in ${env}`}>
            {tenants.map((tenant) => (
              <li key={tenant.id} className="rounded-lg border border-rule bg-surface">
                <div className="border-b border-rule px-4 py-3">
                  <h2 className="sr-only">{nameOf(tenant)}</h2>
                  <TenantName
                    tenant={tenant}
                    action={routes.tenantName(org.slug, app.slug, env, tenant.external_id)}
                    canRename={org.can.install}
                  />
                </div>
                <ul className="grid">
                  {features.map((feature) => (
                    <li
                      key={feature.slug}
                      className="grid gap-2 border-b border-rule/70 px-4 py-3 last:border-b-0"
                    >
                      <h3 className="text-sm font-semibold">
                        {featureName(feature.slug, feature.name)}
                      </h3>
                      <Slot
                        org={org}
                        app={app}
                        env={env}
                        tenant={tenant}
                        feature={feature}
                        cell={cellOf(tenant.external_id, feature.slug)}
                        vocabulary={vocabulary}
                      />
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </>
      )}
    </AppLayout>
  );
}

import { Link, usePoll } from '@inertiajs/react';
import { PuzzleIcon } from 'lucide-react';

import { Digest, EmptyState, PageHeader, RelativeTime, StateLabel } from '@/components/common.tsx';
import type { Tone } from '@/components/common.tsx';
import { InstallDialog } from '@/components/install-dialog.tsx';
import type { Installable } from '@/components/install-dialog.tsx';
import { ReasonDialog } from '@/components/reason-dialog.tsx';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { plural, shortDigest } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import type { AppRef, EnvironmentRef, ExternalTenant, OrgContext } from '@/types/index.ts';

interface Cell {
  tenant: string;
  feature: string;
  artifactDigest: string;
  version: string;
  previousArtifact: string | null;
  grants: string[];
  collections: string[];
  desiredState: 'enabled' | 'disabled';
  observedGeneration: number | null;
  observedArtifact: string | null;
  observedAt: string | null;
  changedAt: string;
  carriedBy: number | null;
}

interface Props {
  org: OrgContext;
  app: AppRef;
  environment: EnvironmentRef;
  tenants: ExternalTenant[];
  features: { slug: string; installable: Installable[] }[];
  installations: Cell[];
  desiredGeneration: number | null;
  pendingPublications: number;
}

/** Desired vs observed: what runtimes last acknowledged for this installation. */
function observedState(cell: Cell): { label: string; tone: Tone } {
  if (cell.carriedBy === null) return { label: 'awaiting publication', tone: 'warn' };
  if (cell.desiredState === 'disabled') {
    return cell.observedArtifact === null || (cell.observedGeneration ?? 0) >= cell.carriedBy
      ? { label: 'disabled', tone: 'idle' }
      : { label: `disabling (gen ${cell.carriedBy})`, tone: 'busy' };
  }
  if (
    cell.observedArtifact === cell.artifactDigest &&
    (cell.observedGeneration ?? 0) >= cell.carriedBy
  ) {
    return { label: 'active', tone: 'ok' };
  }
  return { label: `not yet acknowledged (gen ${cell.carriedBy})`, tone: 'busy' };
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
}: Props) {
  usePoll(15_000, { only: ['installations', 'desiredGeneration', 'pendingPublications'] });
  const env = environment.name;
  const cellOf = (tenant: string, feature: string) =>
    installations.find((cell) => cell.tenant === tenant && cell.feature === feature);
  const enabled = installations.filter((cell) => cell.desiredState === 'enabled').length;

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
            Tenant by feature: what each tenant should run, and what the runtimes acknowledged.
            Desired generation {desiredGeneration ?? '—'}
            {pendingPublications > 0 && `, ${pendingPublications} change(s) awaiting publication`}.
            Every change is a new signed generation.
          </>
        }
        meta={
          <span className="text-graphite">
            {enabled} enabled across {plural(tenants.length, 'tenant')} and{' '}
            {plural(features.length, 'feature')}
          </span>
        }
      />
      {tenants.length === 0 || features.length === 0 ? (
        <EmptyState
          title={tenants.length === 0 ? 'No tenants mapped' : 'No features yet'}
          action={
            tenants.length === 0 ? (
              <Link
                href={routes.environment(org.slug, app.slug, env)}
                className="text-sm font-semibold underline underline-offset-4"
              >
                Map a tenant on the status page
              </Link>
            ) : undefined
          }
        >
          {tenants.length === 0
            ? 'Installs go to explicitly mapped host tenants only.'
            : 'Push and build a feature first.'}
        </EmptyState>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-rule bg-surface">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b border-rule">
                <th
                  scope="col"
                  className="w-56 px-5 py-3 text-left text-xs font-semibold text-graphite"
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
                      className="inline-flex items-center gap-2 hover:underline hover:underline-offset-4"
                    >
                      <PuzzleIcon className="size-4 text-graphite" aria-hidden />
                      <code className="font-semibold">{feature.slug}</code>
                    </Link>
                    <span className="block pl-6 text-xs text-graphite">
                      {feature.installable.length === 0
                        ? 'no approved artifact yet'
                        : plural(feature.installable.length, 'approved artifact')}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {tenants.map((tenant) => (
                <tr key={tenant.id} className="border-b border-rule last:border-0">
                  <th scope="row" className="px-5 py-4 text-left align-top font-normal">
                    <code className="font-semibold">{tenant.external_id}</code>
                    {tenant.name !== null && (
                      <span className="block text-sm text-graphite">{tenant.name}</span>
                    )}
                  </th>
                  {features.map((feature) => {
                    const cell = cellOf(tenant.external_id, feature.slug);
                    const action = routes.installation(
                      org.slug,
                      app.slug,
                      env,
                      tenant.external_id,
                      feature.slug,
                    );
                    return (
                      <td
                        key={feature.slug}
                        className="min-w-72 border-l border-rule px-5 py-4 align-top"
                      >
                        {cell === undefined ? (
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <StateLabel tone="idle" className="font-normal text-graphite">
                              Not installed
                            </StateLabel>
                            {org.can.install && (
                              <InstallDialog
                                action={action}
                                tenant={tenant.external_id}
                                feature={feature.slug}
                                installable={feature.installable}
                                label={
                                  feature.installable.length === 0
                                    ? 'No approved artifact'
                                    : 'Install'
                                }
                              />
                            )}
                          </div>
                        ) : (
                          <CellView
                            cell={cell}
                            action={action}
                            canInstall={org.can.install}
                            installable={feature.installable}
                          />
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </AppLayout>
  );
}

function CellView({
  cell,
  action,
  canInstall,
  installable,
}: {
  cell: Cell;
  action: string;
  canInstall: boolean;
  installable: Installable[];
}) {
  const observed = observedState(cell);
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <StateLabel tone={observed.tone}>{observed.label}</StateLabel>
        <Badge variant={cell.desiredState === 'enabled' ? 'outline' : 'secondary'}>
          desired: {cell.desiredState}
        </Badge>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono font-bold">{cell.version}</span>
        <Digest value={cell.artifactDigest} />
      </div>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-[0.8rem]">
        <dt className="text-graphite">Grants</dt>
        <dd className="flex flex-wrap gap-1">
          {cell.grants.length === 0 ? (
            <span className="text-graphite">none</span>
          ) : (
            cell.grants.map((grant) => (
              <code key={grant} className="rounded-sm bg-sunken px-1">
                {grant}
              </code>
            ))
          )}
        </dd>
        <dt className="text-graphite">Collections</dt>
        <dd className="flex flex-wrap gap-1">
          {cell.collections.length === 0 ? (
            <span className="text-graphite">none</span>
          ) : (
            cell.collections.map((collection) => (
              <code key={collection} className="rounded-sm bg-sunken px-1">
                {collection}
              </code>
            ))
          )}
        </dd>
        <dt className="text-graphite">Changed</dt>
        <dd>
          <RelativeTime value={cell.changedAt} />
          {cell.carriedBy !== null && (
            <span className="text-graphite"> (gen {cell.carriedBy})</span>
          )}
        </dd>
        <dt className="text-graphite">Observed</dt>
        <dd>
          {cell.observedGeneration === null ? (
            <span className="text-graphite">no ack yet</span>
          ) : (
            <span title={cell.observedArtifact ?? undefined}>
              gen {cell.observedGeneration}, {shortDigest(cell.observedArtifact)}{' '}
              <span className="text-graphite">
                <RelativeTime value={cell.observedAt} />
              </span>
            </span>
          )}
        </dd>
        {cell.previousArtifact !== null && (
          <>
            <dt className="text-graphite">Previous</dt>
            <dd>
              <Digest value={cell.previousArtifact} copy={false} />
            </dd>
          </>
        )}
      </dl>
      {canInstall && (
        <div className="flex flex-wrap gap-1.5 border-t border-rule/70 pt-3">
          <InstallDialog
            action={action}
            tenant={cell.tenant}
            feature={cell.feature}
            installable={installable}
            current={{
              artifactDigest: cell.artifactDigest,
              grants: cell.grants,
              collections: cell.collections,
            }}
            label={cell.desiredState === 'disabled' ? 'Re-enable' : 'Change'}
          />
          {cell.previousArtifact !== null && (
            <ReasonDialog
              trigger={
                <Button size="xs" variant="outline">
                  Roll back
                </Button>
              }
              title={`Roll back ${cell.feature} for ${cell.tenant}`}
              description={`Back to ${shortDigest(cell.previousArtifact)}, published as a new, higher generation. Feature data is not rolled back, and a disabled installation stays disabled.`}
              action={`${action}/rollback`}
              submitLabel="Roll back"
            />
          )}
          {cell.desiredState === 'enabled' && (
            <ReasonDialog
              trigger={
                <Button size="xs" variant="destructive" className="ml-auto">
                  Disable
                </Button>
              }
              title={`Disable ${cell.feature} for ${cell.tenant}`}
              description="Its UI and guards leave the next generation. Disabling a required compliance guard changes your policy: say why."
              action={`${action}/disable`}
              submitLabel="Disable"
              destructive
            />
          )}
        </div>
      )}
    </div>
  );
}

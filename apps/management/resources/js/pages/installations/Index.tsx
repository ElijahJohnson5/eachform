import { Link, usePoll } from '@inertiajs/react';

import { EmptyState, PageHeader, Section } from '@/components/common.tsx';
import { InstallDialog } from '@/components/install-dialog.tsx';
import type { Installable } from '@/components/install-dialog.tsx';
import { ReasonDialog } from '@/components/reason-dialog.tsx';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { formatTime, shortDigest } from '@/lib/format.ts';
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
function observedState(cell: Cell): {
  label: string;
  variant: 'success' | 'warning' | 'secondary' | 'info';
} {
  if (cell.carriedBy === null) return { label: 'awaiting publication', variant: 'warning' };
  if (cell.desiredState === 'disabled') {
    return cell.observedArtifact === null || (cell.observedGeneration ?? 0) >= cell.carriedBy
      ? { label: 'disabled', variant: 'secondary' }
      : { label: `disabling (gen ${cell.carriedBy})`, variant: 'info' };
  }
  if (
    cell.observedArtifact === cell.artifactDigest &&
    (cell.observedGeneration ?? 0) >= cell.carriedBy
  ) {
    return { label: 'active', variant: 'success' };
  }
  return { label: `not yet acknowledged (gen ${cell.carriedBy})`, variant: 'info' };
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

  return (
    <AppLayout
      org={org}
      app={app}
      environment={environment}
      title="Installations"
      crumbs={[{ label: 'Installations' }]}
    >
      <PageHeader
        title="Installations"
        description={
          <>
            Tenant × feature. Desired generation {desiredGeneration ?? '—'}
            {pendingPublications > 0 && `, ${pendingPublications} change(s) awaiting publication`}.
            Every change is a new signed generation.
          </>
        }
      />
      {tenants.length === 0 || features.length === 0 ? (
        <EmptyState title={tenants.length === 0 ? 'No tenants mapped' : 'No features yet'}>
          {tenants.length === 0 ? (
            <Link href={routes.environment(org.slug, app.slug, env)} className="underline">
              Map a tenant explicitly first
            </Link>
          ) : (
            'Push and build a feature first.'
          )}
        </EmptyState>
      ) : (
        <Section title="Matrix">
          <div className="overflow-x-auto">
            <table className="w-full border-separate border-spacing-2 text-sm">
              <thead>
                <tr>
                  <th scope="col" className="text-left text-xs font-medium text-muted-foreground">
                    Tenant
                  </th>
                  {features.map((feature) => (
                    <th
                      key={feature.slug}
                      scope="col"
                      className="text-left font-mono text-xs font-medium"
                    >
                      <Link
                        href={routes.feature(org.slug, app.slug, feature.slug)}
                        className="hover:underline"
                      >
                        {feature.slug}
                      </Link>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tenants.map((tenant) => (
                  <tr key={tenant.id}>
                    <th scope="row" className="text-left align-top font-mono text-xs">
                      {tenant.external_id}
                      {tenant.name !== null && (
                        <span className="block font-sans text-muted-foreground">{tenant.name}</span>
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
                          className="min-w-64 rounded-lg p-3 align-top ring-1 ring-foreground/10"
                        >
                          {cell === undefined ? (
                            <div className="grid gap-2">
                              <span className="text-muted-foreground">Not installed</span>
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
        </Section>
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
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-1">
        <Badge variant={cell.desiredState === 'enabled' ? 'success' : 'secondary'}>
          {cell.desiredState}
        </Badge>
        <Badge variant={observed.variant}>{observed.label}</Badge>
      </div>
      <p>
        <strong>{cell.version}</strong>{' '}
        <code className="text-xs" title={cell.artifactDigest}>
          {shortDigest(cell.artifactDigest)}
        </code>
      </p>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-2 text-xs">
        <dt className="text-muted-foreground">Grants</dt>
        <dd>{cell.grants.join(', ') || 'none'}</dd>
        <dt className="text-muted-foreground">Collections</dt>
        <dd>{cell.collections.join(', ') || 'none'}</dd>
        <dt className="text-muted-foreground">Changed</dt>
        <dd>
          {formatTime(cell.changedAt)}
          {cell.carriedBy !== null && ` (gen ${cell.carriedBy})`}
        </dd>
        <dt className="text-muted-foreground">Observed</dt>
        <dd>
          {cell.observedGeneration === null
            ? 'no ack yet'
            : `gen ${cell.observedGeneration}, ${shortDigest(cell.observedArtifact)} at ${formatTime(cell.observedAt)}`}
        </dd>
        {cell.previousArtifact !== null && (
          <>
            <dt className="text-muted-foreground">Previous</dt>
            <dd>
              <code title={cell.previousArtifact}>{shortDigest(cell.previousArtifact)}</code>
            </dd>
          </>
        )}
      </dl>
      {canInstall && (
        <div className="flex flex-wrap gap-1">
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
          {cell.desiredState === 'enabled' && (
            <ReasonDialog
              trigger={
                <Button size="xs" variant="destructive">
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
        </div>
      )}
    </div>
  );
}

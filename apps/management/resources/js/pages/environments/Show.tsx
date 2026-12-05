import { Form, Link, usePoll } from '@inertiajs/react';
import type { ReactNode } from 'react';

import {
  Digest,
  EmptyState,
  FieldError,
  GenerationSync,
  LeaseClock,
  PageHeader,
  RelativeTime,
  Section,
  StateLabel,
} from '@/components/common.tsx';
import type { Tone } from '@/components/common.tsx';
import { NameThisTenant } from '@/components/installations/tenant-name.tsx';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { formatDuration, plural } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import type {
  AppRef,
  EnvironmentRef,
  ExternalTenant,
  OrgContext,
  RuntimeInstance,
} from '@/types/index.ts';

interface Generation {
  generation: number;
  issuedAt: string;
  notAfter: string;
  reason: 'change' | 'reissue';
  contractDigest: string;
  snapshotDigest: string;
}

interface Props {
  org: OrgContext;
  app: AppRef;
  environment: EnvironmentRef;
  activeContract: string | null;
  desired: Generation | null;
  pendingPublications: number;
  instances: RuntimeInstance[];
  tenants: ExternalTenant[];
  lease: { min: number; max: number; default: number };
}

const STATE_TONE: Record<RuntimeInstance['state'], Tone> = {
  active: 'ok',
  expired: 'bad',
  unknown: 'idle',
  error: 'warn',
};

/** The lowest generation a runtime has activated: what every tenant is sure to be served. */
function ackedGeneration(instances: readonly RuntimeInstance[]): number | null {
  const generations = instances
    .map((instance) => instance.active_generation)
    .filter((generation): generation is number => generation !== null);
  return generations.length === 0 ? null : Math.min(...generations);
}

export default function Show({
  org,
  app,
  environment,
  activeContract,
  desired,
  pendingPublications,
  instances,
  tenants,
  lease,
}: Props) {
  // Runtime acks arrive in the background; refresh just the status props.
  usePoll(15_000, { only: ['instances', 'desired', 'pendingPublications'] });
  const env = environment.name;
  const acked = ackedGeneration(instances);

  return (
    <AppLayout
      org={org}
      app={app}
      environment={environment}
      title={`${env} status`}
      status={<GenerationSync desired={desired?.generation} acked={acked} />}
    >
      <PageHeader
        title={<span className="font-mono tracking-[-0.03em]">{env}</span>}
        description="What the control plane published for this environment, and what its runtimes last acknowledged."
        meta={
          <>
            {environment.isTest && <Badge variant="secondary">test environment</Badge>}
            <span className="text-graphite">{plural(tenants.length, 'tenant')} mapped</span>
          </>
        }
      />

      <div className="grid overflow-hidden rounded-lg border border-rule bg-surface sm:grid-cols-2 xl:grid-cols-4">
        <Reading label="Desired generation">
          {desired === null ? (
            <span className="text-graphite">Nothing published yet</span>
          ) : (
            <>
              <span className="font-mono text-3xl leading-none font-bold text-seal-ink">
                {desired.generation}
              </span>
              <span className="text-sm text-graphite">
                {desired.reason === 'change' ? 'New content' : 'Reissued unchanged'},{' '}
                <RelativeTime value={desired.issuedAt} />
              </span>
            </>
          )}
        </Reading>
        <Reading label="Acknowledged by runtimes">
          <GenerationSync desired={desired?.generation} acked={acked} className="text-lg" />
          <span className="text-sm text-graphite">
            {instances.length === 0
              ? 'No runtime has reported yet'
              : `${instances.filter((instance) => instance.state === 'active').length} of ${plural(instances.length, 'runtime')} active`}
          </span>
        </Reading>
        <Reading label="Lease">
          {desired === null ? (
            <span className="text-graphite">—</span>
          ) : (
            <LeaseClock issuedAt={desired.issuedAt} notAfter={desired.notAfter} />
          )}
          <span className="text-sm text-graphite">
            {formatDuration(environment.leaseSeconds)} per generation
          </span>
        </Reading>
        <Reading label="Active contract">
          {activeContract === null ? (
            <Link
              href={routes.contracts(org.slug, app.slug, env)}
              className="text-sm font-semibold text-drift underline underline-offset-4"
            >
              None: register and activate one
            </Link>
          ) : (
            <Digest value={activeContract} />
          )}
          <span className="text-sm">
            {pendingPublications === 0 ? (
              <span className="text-graphite">Nothing awaiting publication</span>
            ) : (
              <StateLabel tone="warn">
                {plural(pendingPublications, 'change')} not yet published
              </StateLabel>
            )}
          </span>
        </Reading>
      </div>

      <Section
        title="Runtimes"
        description="Each runtime sidecar's last acknowledgement. A runtime is current when its active generation equals the desired one."
      >
        {instances.length === 0 ? (
          <EmptyState
            title="No runtime has acknowledged yet"
            action={
              <Link
                href={routes.guide(org.slug, app.slug, env)}
                className="text-sm font-semibold underline underline-offset-4"
              >
                Connect a runtime
              </Link>
            }
          >
            Run the sidecar next to the host backend with a runtime credential.
          </EmptyState>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Instance</TableHead>
                <TableHead>State</TableHead>
                <TableHead>Active / desired</TableHead>
                <TableHead>Last error</TableHead>
                <TableHead>Kill switch</TableHead>
                <TableHead>Last ack</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {instances.map((instance) => {
                const current =
                  desired !== null && instance.active_generation === desired.generation;
                return (
                  <TableRow key={instance.id}>
                    <TableCell className="max-w-56">
                      <span
                        className="block truncate font-mono text-[0.8rem]"
                        title={instance.instance_id}
                      >
                        {instance.instance_id}
                      </span>
                      <span className="block text-xs text-graphite">
                        runtime v{instance.runtime_version}
                      </span>
                    </TableCell>
                    <TableCell>
                      <StateLabel tone={STATE_TONE[instance.state]}>{instance.state}</StateLabel>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <span className="font-mono font-semibold">
                        {instance.active_generation ?? '—'} / {desired?.generation ?? '—'}
                      </span>{' '}
                      {desired !== null && (
                        <Badge variant={current ? 'success' : 'warning'}>
                          {current ? 'current' : 'behind'}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="max-w-72 text-sm">
                      {instance.last_error === null ? (
                        '—'
                      ) : (
                        <span className="text-halted">
                          <code className="font-semibold">{instance.last_error.code}</code>{' '}
                          {instance.last_error.message}
                          {instance.last_error.generation !== undefined &&
                            ` (generation ${instance.last_error.generation})`}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="text-sm">
                      {instance.kill_switch === null ? (
                        <span className="text-graphite">off</span>
                      ) : (
                        <span
                          className={
                            (instance.kill_switch.entries ?? 0) > 0
                              ? 'font-semibold text-halted'
                              : undefined
                          }
                        >
                          {plural(instance.kill_switch.entries ?? 0, 'entry', 'entries')}{' '}
                          <Digest value={instance.kill_switch.digest} copy={false} />
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="text-sm">
                      <RelativeTime value={instance.last_seen_at} />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Section>

      <div className="grid items-start gap-6 lg:grid-cols-2">
        <Section
          title="Tenants"
          description="The tenants your app has mapped here, by the id your app knows them by. Nothing reaches a tenant until someone installs it for them."
          actions={
            <Link
              href={routes.installations(org.slug, app.slug, env)}
              className="text-sm font-semibold whitespace-nowrap hover:underline hover:underline-offset-4"
            >
              See installations
            </Link>
          }
        >
          {tenants.length === 0 ? (
            <EmptyState title="No tenants mapped" />
          ) : (
            <ul className="grid divide-y divide-rule/70 text-sm">
              {tenants.map((tenant) => (
                <li key={tenant.id} className="flex items-center gap-3 py-2">
                  <code className="font-semibold">{tenant.external_id}</code>
                  {tenant.name !== null ? (
                    <span className="text-graphite">{tenant.name}</span>
                  ) : (
                    org.can.install && (
                      <NameThisTenant href={routes.installations(org.slug, app.slug, env)} />
                    )
                  )}
                  {org.can.manageEnvironments && (
                    <Form
                      action={routes.studioEligibility(org.slug, app.slug, env)}
                      method="put"
                      className="ml-auto"
                      transform={() => ({
                        external_id: tenant.external_id,
                        enabled: !tenant.studio_enabled,
                      })}
                    >
                      {({ processing }) => (
                        <Button type="submit" size="xs" variant="outline" disabled={processing}>
                          {tenant.studio_enabled ? 'Disable Studio' : 'Enable Studio'}
                        </Button>
                      )}
                    </Form>
                  )}
                </li>
              ))}
            </ul>
          )}
          {org.can.install && (
            <Form
              action={routes.tenants(org.slug, app.slug, env)}
              method="post"
              className="grid gap-2 rounded-md bg-sunken p-4"
              resetOnSuccess
            >
              {({ errors, processing }) => (
                <>
                  <div className="flex flex-wrap items-end gap-3">
                    <div className="grid gap-2">
                      <Label htmlFor="tenant-id">Host tenant id</Label>
                      <Input
                        id="tenant-id"
                        name="external_id"
                        required
                        maxLength={128}
                        className="w-44 font-mono"
                      />
                    </div>
                    <div className="grid gap-2">
                      <Label htmlFor="tenant-name">Name (optional)</Label>
                      <Input id="tenant-name" name="name" maxLength={255} className="w-44" />
                    </div>
                    <Button type="submit" disabled={processing}>
                      Map tenant
                    </Button>
                  </div>
                  <FieldError message={errors['external_id'] ?? errors['name']} />
                </>
              )}
            </Form>
          )}
        </Section>

        <Section
          title="Lease"
          description="How long runtimes may keep using a generation without reaching the control plane."
        >
          <p className="text-sm">
            Currently <strong>{formatDuration(environment.leaseSeconds)}</strong> (
            {environment.leaseSeconds} s). The control plane reissues unchanged content when half of
            it is used.
          </p>
          {org.can.manageEnvironments && (
            <Form
              action={routes.lease(org.slug, app.slug, env)}
              method="put"
              className="grid gap-2"
            >
              {({ errors, processing }) => (
                <>
                  <div className="flex items-end gap-2">
                    <div className="grid gap-2">
                      <Label htmlFor="lease">Lease in seconds</Label>
                      <Input
                        id="lease"
                        name="lease_seconds"
                        type="number"
                        min={lease.min}
                        max={lease.max}
                        defaultValue={environment.leaseSeconds}
                        className="w-40 font-mono"
                        aria-invalid={errors['lease_seconds'] !== undefined}
                      />
                    </div>
                    <Button type="submit" disabled={processing}>
                      Save
                    </Button>
                  </div>
                  <p className="text-xs text-graphite">
                    {formatDuration(lease.min)} to {formatDuration(lease.max)}; applies from the
                    next generation.
                  </p>
                  <FieldError message={errors['lease_seconds']} />
                </>
              )}
            </Form>
          )}
        </Section>
      </div>
    </AppLayout>
  );
}

function Reading({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid content-start gap-2 border-rule p-5 not-last:border-b sm:nth-[odd]:border-r xl:border-b-0 xl:not-last:border-r">
      <p className="text-xs font-semibold text-graphite">{label}</p>
      {children}
    </div>
  );
}

import { Form, Link, usePoll } from '@inertiajs/react';

import {
  Digest,
  EmptyState,
  Facts,
  FieldError,
  PageHeader,
  Section,
} from '@/components/common.tsx';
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
import { formatDuration, formatTime } from '@/lib/format.ts';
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

const STATE_VARIANT = {
  active: 'success',
  expired: 'warning',
  unknown: 'secondary',
  error: 'destructive',
} as const;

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

  return (
    <AppLayout org={org} app={app} environment={environment} title={`${env} status`}>
      <PageHeader
        title={
          <>
            {env} {environment.isTest && <Badge variant="secondary">test</Badge>}
          </>
        }
        description="Desired state published by the control plane, and what runtimes last acknowledged."
      />

      <Section title="Desired state">
        <Facts
          items={[
            [
              'Active contract',
              activeContract === null ? (
                <span className="text-muted-foreground">
                  None —{' '}
                  <Link href={routes.contracts(org.slug, app.slug, env)} className="underline">
                    register and activate one
                  </Link>
                </span>
              ) : (
                <Digest value={activeContract} />
              ),
            ],
            [
              'Desired generation',
              desired === null ? (
                <span className="text-muted-foreground">Nothing published yet</span>
              ) : (
                <span>
                  {desired.generation}{' '}
                  <span className="text-muted-foreground">
                    ({desired.reason}, issued {formatTime(desired.issuedAt)}, valid until{' '}
                    {formatTime(desired.notAfter)})
                  </span>
                </span>
              ),
            ],
            [
              'Awaiting publication',
              pendingPublications === 0 ? (
                'Nothing'
              ) : (
                <Badge variant="warning">{pendingPublications} change(s) not yet published</Badge>
              ),
            ],
            ['Lease', formatDuration(environment.leaseSeconds)],
          ]}
        />
      </Section>

      <Section
        title="Runtimes"
        description="Each runtime sidecar's last acknowledgement. A runtime is current when its active generation equals the desired one."
      >
        {instances.length === 0 ? (
          <EmptyState title="No runtime has acknowledged yet">
            <Link href={routes.guide(org.slug, app.slug, env)} className="underline">
              Connect a runtime
            </Link>{' '}
            with a runtime credential.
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
                    <TableCell>
                      <span className="font-mono text-xs">{instance.instance_id}</span>
                      <span className="block text-xs text-muted-foreground">
                        v{instance.runtime_version}
                      </span>
                    </TableCell>
                    <TableCell>
                      <Badge variant={STATE_VARIANT[instance.state]}>{instance.state}</Badge>
                    </TableCell>
                    <TableCell>
                      {instance.active_generation ?? '—'} / {desired?.generation ?? '—'}{' '}
                      {desired !== null && (
                        <Badge variant={current ? 'success' : 'warning'}>
                          {current ? 'current' : 'behind'}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="max-w-64 text-xs">
                      {instance.last_error === null ? (
                        '—'
                      ) : (
                        <span>
                          <span className="font-mono">{instance.last_error.code}</span>{' '}
                          {instance.last_error.message}
                          {instance.last_error.generation !== undefined &&
                            ` (generation ${instance.last_error.generation})`}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="text-xs">
                      {instance.kill_switch === null ? (
                        'off'
                      ) : (
                        <span>
                          {instance.kill_switch.entries ?? 0} entries{' '}
                          <Digest value={instance.kill_switch.digest} />
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="text-xs">{formatTime(instance.last_seen_at)}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Section>

      <div className="grid gap-6 lg:grid-cols-2">
        <Section
          title="Tenants"
          description="Explicit mappings. Nothing is installed for a tenant until someone installs it."
        >
          {tenants.length === 0 ? (
            <EmptyState title="No tenants mapped" />
          ) : (
            <ul className="grid gap-1 text-sm">
              {tenants.map((tenant) => (
                <li key={tenant.id} className="flex items-center gap-2">
                  <span className="font-mono">{tenant.external_id}</span>
                  {tenant.name !== null && (
                    <span className="text-muted-foreground">{tenant.name}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {org.can.install && (
            <Form
              action={routes.tenants(org.slug, app.slug, env)}
              method="post"
              className="grid gap-2 border-t pt-3"
              resetOnSuccess
            >
              {({ errors, processing }) => (
                <>
                  <div className="flex flex-wrap items-end gap-2">
                    <div className="grid gap-1.5">
                      <Label htmlFor="tenant-id">Host tenant id</Label>
                      <Input
                        id="tenant-id"
                        name="external_id"
                        required
                        maxLength={128}
                        className="w-48"
                      />
                    </div>
                    <div className="grid gap-1.5">
                      <Label htmlFor="tenant-name">Name (optional)</Label>
                      <Input id="tenant-name" name="name" maxLength={255} className="w-48" />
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
          description="How long runtimes may use a generation without reaching the control plane."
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
                    <div className="grid gap-1.5">
                      <Label htmlFor="lease">Lease in seconds</Label>
                      <Input
                        id="lease"
                        name="lease_seconds"
                        type="number"
                        min={lease.min}
                        max={lease.max}
                        defaultValue={environment.leaseSeconds}
                        className="w-40"
                        aria-invalid={errors['lease_seconds'] !== undefined}
                      />
                    </div>
                    <Button type="submit" disabled={processing}>
                      Save
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground">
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

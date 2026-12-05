import { Form, Link } from '@inertiajs/react';

import { EmptyState, FieldError, PageHeader, Section } from '@/components/common.tsx';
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
import { formatDuration } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import type { AppRef, EnvironmentRef, OrgContext } from '@/types/index.ts';

interface Props {
  org: OrgContext;
  app: AppRef;
  environments: EnvironmentRef[];
}

/** Settings: the application's environments and creating one (moved here from the overview). */
export default function Index({ org, app, environments }: Props) {
  return (
    <AppLayout org={org} app={app} title="Environments" crumbs={[{ label: 'Environments' }]}>
      <PageHeader
        title="Environments"
        description="Each environment has its own contracts, tenants, installs and runtimes, for example development and production."
      />
      <Section title="Your environments">
        {environments.length === 0 ? (
          <EmptyState title="No environments yet">
            {org.can.manageEnvironments
              ? 'Create one below, for example development or production.'
              : 'An owner creates environments.'}
          </EmptyState>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Environment</TableHead>
                <TableHead>Published generation</TableHead>
                <TableHead>Lease</TableHead>
                <TableHead className="text-right">Go to</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {environments.map((environment) => (
                <TableRow key={environment.name}>
                  <TableCell>
                    <Link
                      href={routes.environment(org.slug, app.slug, environment.name)}
                      className="inline-flex items-center gap-2 font-mono font-semibold hover:underline hover:underline-offset-4"
                    >
                      {environment.name}
                      {environment.isTest && (
                        <span className="rounded-sm bg-dormant-soft px-1 font-sans text-[0.68rem] font-medium text-dormant">
                          test
                        </span>
                      )}
                    </Link>
                  </TableCell>
                  <TableCell className="font-mono font-semibold text-seal-ink">
                    {environment.lastGeneration === 0 ? (
                      <span className="font-sans font-normal text-graphite">none yet</span>
                    ) : (
                      environment.lastGeneration
                    )}
                  </TableCell>
                  <TableCell>{formatDuration(environment.leaseSeconds)}</TableCell>
                  <TableCell className="text-right">
                    <span className="inline-flex gap-4 text-sm">
                      <Link
                        href={routes.contracts(org.slug, app.slug, environment.name)}
                        className="text-graphite hover:text-ink"
                      >
                        Contracts
                      </Link>
                      <Link
                        href={routes.installations(org.slug, app.slug, environment.name)}
                        className="text-graphite hover:text-ink"
                      >
                        Tenants & installs
                      </Link>
                      <Link
                        href={routes.environment(org.slug, app.slug, environment.name)}
                        className="font-semibold hover:underline hover:underline-offset-4"
                      >
                        Status
                      </Link>
                    </span>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {org.can.manageEnvironments && (
          <Form
            action={routes.environments(org.slug, app.slug)}
            method="post"
            className="grid gap-3 rounded-md bg-sunken p-4"
            resetOnSuccess
          >
            {({ errors, processing }) => (
              <>
                <p className="text-sm font-bold">New environment</p>
                <div className="flex flex-wrap items-end gap-3">
                  <div className="grid gap-2">
                    <Label htmlFor="env-name">Name</Label>
                    <Input
                      id="env-name"
                      name="name"
                      required
                      maxLength={32}
                      placeholder="production"
                      className="w-48 font-mono"
                    />
                  </div>
                  <div className="grid gap-2">
                    <Label htmlFor="env-lease">Lease (seconds)</Label>
                    <Input
                      id="env-lease"
                      name="lease_seconds"
                      type="number"
                      min={60}
                      defaultValue={86400}
                      className="w-32"
                    />
                  </div>
                  <label className="flex h-8 items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      name="is_test"
                      value="1"
                      className="size-4 accent-seal"
                    />
                    Test environment (short leases allowed)
                  </label>
                  <Button type="submit" disabled={processing}>
                    Create environment
                  </Button>
                </div>
                <FieldError message={errors['name'] ?? errors['lease_seconds']} />
              </>
            )}
          </Form>
        )}
      </Section>
    </AppLayout>
  );
}

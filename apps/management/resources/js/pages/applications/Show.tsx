import { Form, Link } from '@inertiajs/react';
import { ArrowRightIcon, PuzzleIcon } from 'lucide-react';

import { EmptyState, FieldError, PageHeader, RelativeTime, Section } from '@/components/common.tsx';
import { DraftUpload } from '@/components/draft-upload.tsx';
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
import type { AppRef, EnvironmentRef, Feature, OrgContext } from '@/types/index.ts';

interface Props {
  org: OrgContext;
  app: AppRef;
  environments: EnvironmentRef[];
  features: Feature[];
}

export default function Show({ org, app, environments, features }: Props) {
  return (
    <AppLayout org={org} app={app} title={app.name}>
      <PageHeader
        title={app.name}
        description="Environments receive signed generations from the control plane; features are built once and installed per tenant."
        meta={
          <>
            <code className="text-graphite">{app.slug}</code>
            <span className="text-graphite">
              {plural(environments.length, 'environment')}, {plural(features.length, 'feature')}
            </span>
          </>
        }
      />

      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="grid min-w-0 gap-6">
          <Section
            title="Environments"
            description="Each has its own contracts, tenants, installations and runtimes."
          >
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
                    <TableHead>Generation</TableHead>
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
                            Installations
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

          <Section
            title="Features"
            description="Pushed with adaptive feature push, or uploaded here. Open one for its drafts, builds and releases."
          >
            {features.length === 0 ? (
              <EmptyState title="No features yet">
                A feature appears with its first pushed draft.
              </EmptyState>
            ) : (
              <ul className="grid gap-2 md:grid-cols-2">
                {features.map((feature) => (
                  <li key={feature.id}>
                    <Link
                      href={routes.feature(org.slug, app.slug, feature.slug)}
                      className="group flex items-center gap-3 rounded-md border border-rule px-3 py-2.5 transition-colors hover:border-rule-strong hover:bg-sunken/60"
                    >
                      <PuzzleIcon className="size-4 shrink-0 text-graphite" aria-hidden />
                      <span className="grid min-w-0 flex-1 gap-0.5">
                        <code className="truncate text-sm font-semibold">{feature.slug}</code>
                        <span className="text-xs text-graphite">
                          created <RelativeTime value={feature.created_at} />
                        </span>
                      </span>
                      <ArrowRightIcon
                        className="size-4 text-graphite group-hover:text-ink"
                        aria-hidden
                      />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>

        {org.can.pushDrafts && (
          <Section
            title="Upload a feature"
            description="Creates the feature with its first draft, or adds a revision to it."
          >
            <DraftUpload org={org.slug} app={app.slug} />
          </Section>
        )}
      </div>
    </AppLayout>
  );
}

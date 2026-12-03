import { Form, Link } from '@inertiajs/react';

import { EmptyState, FieldError, PageHeader, Section } from '@/components/common.tsx';
import { DraftUpload } from '@/components/draft-upload.tsx';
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
      <PageHeader title={app.name} description={<span className="font-mono">{app.slug}</span>} />

      <Section
        title="Environments"
        description="Each has its own contracts, tenants, installations and runtimes."
      >
        {environments.length === 0 ? (
          <EmptyState title="No environments yet" />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Lease</TableHead>
                <TableHead>Generation</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {environments.map((environment) => (
                <TableRow key={environment.name}>
                  <TableCell>
                    <Link
                      href={routes.environment(org.slug, app.slug, environment.name)}
                      className="font-medium hover:underline"
                    >
                      {environment.name}
                    </Link>{' '}
                    {environment.isTest && <Badge variant="secondary">test</Badge>}
                  </TableCell>
                  <TableCell>{formatDuration(environment.leaseSeconds)}</TableCell>
                  <TableCell>{environment.lastGeneration}</TableCell>
                  <TableCell className="text-right">
                    <Link
                      href={routes.installations(org.slug, app.slug, environment.name)}
                      className="text-sm hover:underline"
                    >
                      Installations
                    </Link>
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
            className="flex flex-wrap items-end gap-3 border-t pt-3"
            resetOnSuccess
          >
            {({ errors, processing }) => (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor="env-name">New environment</Label>
                  <Input
                    id="env-name"
                    name="name"
                    required
                    maxLength={32}
                    placeholder="production"
                    className="w-48"
                  />
                </div>
                <div className="grid gap-1.5">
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
                <label className="flex items-center gap-2 pb-1.5 text-sm">
                  <input type="checkbox" name="is_test" value="1" /> Test environment (short leases
                  allowed)
                </label>
                <Button type="submit" disabled={processing}>
                  Create
                </Button>
                <div className="basis-full">
                  <FieldError message={errors['name'] ?? errors['lease_seconds']} />
                </div>
              </>
            )}
          </Form>
        )}
      </Section>

      <Section
        title="Features"
        description="Pushed from the CLI (adaptive feature push) or uploaded here."
      >
        {features.length === 0 ? (
          <EmptyState title="No features yet">
            A feature appears with its first pushed draft.
          </EmptyState>
        ) : (
          <ul className="grid gap-2 sm:grid-cols-2">
            {features.map((feature) => (
              <li key={feature.id}>
                <Link
                  href={routes.feature(org.slug, app.slug, feature.slug)}
                  className="grid gap-0.5 rounded-lg p-3 ring-1 ring-foreground/10 hover:bg-muted"
                >
                  <span className="font-mono text-sm font-medium">{feature.slug}</span>
                  <span className="text-xs text-muted-foreground">
                    since {formatTime(feature.created_at)}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Section>

      {org.can.pushDrafts && (
        <Section
          title="Upload a feature"
          description="Creates the feature on its first draft, or a new revision."
        >
          <DraftUpload org={org.slug} app={app.slug} />
        </Section>
      )}
    </AppLayout>
  );
}

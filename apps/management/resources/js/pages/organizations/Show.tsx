import { Form, Link } from '@inertiajs/react';
import { ArrowRightIcon, BoxesIcon } from 'lucide-react';

import { EmptyState, FieldError, PageHeader, Section } from '@/components/common.tsx';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { plural } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import type { OrgContext } from '@/types/index.ts';

// Mirrors `ShowProps` in src/http/handlers/organizations.rs (serde camelCase); nothing generates
// it, so tests/inertia.rs and tests/ui_pages.rs assert the wire shape this type relies on.
interface Organization {
  id: string;
  name: string;
  slug: string;
}

interface HostApplication {
  id: string;
  organization_id: string;
  name: string;
  slug: string;
}

interface Props {
  org: OrgContext;
  organization: Organization;
  applications: HostApplication[];
  applicationCount: number;
}

export default function Show({ org, applications, applicationCount }: Props) {
  return (
    <AppLayout org={org} title="Applications">
      <PageHeader
        title="Applications"
        description={`The host products ${org.name} delivers features into. Each has its own environments, contracts and features.`}
        meta={<span className="text-graphite">{plural(applicationCount, 'application')}</span>}
      />
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_22rem]">
        {applications.length === 0 ? (
          <EmptyState title="No applications yet">
            {org.can.manageEnvironments
              ? 'Register the host application with the slug its contract bundle uses.'
              : 'An owner registers applications.'}
          </EmptyState>
        ) : (
          <ul className="grid gap-3 md:grid-cols-2">
            {applications.map((application) => (
              <li key={application.id}>
                <Link
                  href={routes.app(org.slug, application.slug)}
                  className="group flex items-center gap-4 rounded-lg border border-rule bg-surface p-4 transition-colors hover:border-rule-strong focus-visible:ring-3 focus-visible:ring-seal/35 focus-visible:outline-none"
                >
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-sunken text-graphite">
                    <BoxesIcon className="size-5" aria-hidden />
                  </span>
                  <span className="grid min-w-0 flex-1 gap-0.5">
                    <span className="truncate font-bold">{application.name}</span>
                    <code className="truncate text-xs text-graphite">{application.slug}</code>
                  </span>
                  <ArrowRightIcon
                    className="size-4 text-graphite transition-transform group-hover:translate-x-0.5 group-hover:text-ink"
                    aria-hidden
                  />
                </Link>
              </li>
            ))}
          </ul>
        )}
        {org.can.manageEnvironments && (
          <Section
            title="Register an application"
            description="The slug is the appId in the host's contract bundle."
          >
            <Form
              action={routes.applications(org.slug)}
              method="post"
              className="grid gap-4"
              resetOnSuccess
            >
              {({ errors, processing }) => (
                <>
                  <div className="grid gap-2">
                    <Label htmlFor="app-name">Name</Label>
                    <Input
                      id="app-name"
                      name="name"
                      required
                      maxLength={255}
                      placeholder="Field Service"
                    />
                    <FieldError message={errors['name']} />
                  </div>
                  <div className="grid gap-2">
                    <Label htmlFor="app-slug">Slug</Label>
                    <Input
                      id="app-slug"
                      name="slug"
                      required
                      maxLength={63}
                      pattern="[a-z][a-z0-9-]*"
                      placeholder="fieldservice"
                      className="font-mono"
                      aria-invalid={errors['slug'] !== undefined}
                    />
                    <FieldError message={errors['slug']} />
                  </div>
                  <Button type="submit" className="w-fit" disabled={processing}>
                    Register application
                  </Button>
                </>
              )}
            </Form>
          </Section>
        )}
      </div>
    </AppLayout>
  );
}

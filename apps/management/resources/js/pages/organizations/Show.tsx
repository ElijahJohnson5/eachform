import { Form, Link } from '@inertiajs/react';

import { EmptyState, FieldError, PageHeader, Section } from '@/components/common.tsx';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { AppLayout } from '@/layouts/app-layout.tsx';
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
        description={`${applicationCount} registered in ${org.name}.`}
      />
      <Section title="Applications">
        {applications.length === 0 ? (
          <EmptyState title="No applications yet">
            {org.can.manageEnvironments
              ? 'Register the host application below.'
              : 'An owner registers applications.'}
          </EmptyState>
        ) : (
          <ul className="grid gap-2 sm:grid-cols-2">
            {applications.map((application) => (
              <li key={application.id}>
                <Link
                  href={routes.app(org.slug, application.slug)}
                  className="grid gap-0.5 rounded-lg p-3 ring-1 ring-foreground/10 hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                >
                  <span className="font-medium">{application.name}</span>
                  <span className="font-mono text-xs text-muted-foreground">
                    {application.slug}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Section>
      {org.can.manageEnvironments && (
        <Section
          title="Register an application"
          description="The slug is the appId the host's contract bundle uses."
        >
          <Form
            action={routes.applications(org.slug)}
            method="post"
            className="grid max-w-md gap-3"
            resetOnSuccess
          >
            {({ errors, processing }) => (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor="app-name">Name</Label>
                  <Input id="app-name" name="name" required maxLength={255} />
                  <FieldError message={errors['name']} />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="app-slug">Slug</Label>
                  <Input
                    id="app-slug"
                    name="slug"
                    required
                    maxLength={63}
                    pattern="[a-z][a-z0-9-]*"
                    placeholder="fieldservice"
                    aria-invalid={errors['slug'] !== undefined}
                  />
                  <FieldError message={errors['slug']} />
                </div>
                <Button type="submit" className="w-fit" disabled={processing}>
                  Register
                </Button>
              </>
            )}
          </Form>
        </Section>
      )}
    </AppLayout>
  );
}

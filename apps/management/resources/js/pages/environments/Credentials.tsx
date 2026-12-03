import { Form, Link } from '@inertiajs/react';

import { FieldError, PageHeader, Section } from '@/components/common.tsx';
import { CredentialTable } from '@/components/credential-table.tsx';
import { IssuedSecret } from '@/components/issued-secret.tsx';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { routes } from '@/lib/routes.ts';
import type { AppRef, Credential, EnvironmentRef, IssuedToken, OrgContext } from '@/types/index.ts';

interface Props {
  org: OrgContext;
  app: AppRef;
  environment: EnvironmentRef;
  credentials: Credential[];
  issued?: IssuedToken;
}

export default function Credentials({ org, app, environment, credentials, issued }: Props) {
  const env = environment.name;
  return (
    <AppLayout
      org={org}
      app={app}
      environment={environment}
      title="Runtime credentials"
      crumbs={[{ label: 'Runtime credentials' }]}
    >
      <PageHeader
        title="Runtime credentials"
        description={
          <>
            A runtime sidecar syncs this environment's signed snapshots with one of these (scope{' '}
            <code>runtime:sync</code>). See the{' '}
            <Link href={routes.guide(org.slug, app.slug, env)} className="underline">
              integration guide
            </Link>
            .
          </>
        }
      />
      {issued !== undefined && (
        <IssuedSecret
          title={`Runtime credential "${issued.name}" created`}
          label="runtime credential"
          secret={issued.token}
        />
      )}
      <Section title="Credentials">
        <CredentialTable
          org={org.slug}
          credentials={credentials}
          canRevoke={() => org.can.manageCredentials}
        />
      </Section>
      {org.can.manageCredentials ? (
        <Section title="Issue a runtime credential">
          <Form
            action={routes.runtimeCredentials(org.slug, app.slug, env)}
            method="post"
            className="grid max-w-md gap-2"
          >
            {({ errors, processing }) => (
              <>
                <div className="flex items-end gap-2">
                  <div className="grid flex-1 gap-1.5">
                    <Label htmlFor="credential-name">Name</Label>
                    <Input
                      id="credential-name"
                      name="name"
                      required
                      maxLength={100}
                      placeholder="prod-runtime-1"
                    />
                  </div>
                  <Button type="submit" disabled={processing}>
                    Issue
                  </Button>
                </div>
                <FieldError message={errors['name']} />
              </>
            )}
          </Form>
        </Section>
      ) : (
        <p className="text-sm text-muted-foreground">
          Owners issue and revoke runtime credentials.
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        Build-worker credentials are platform-wide (not tied to an organization), so operators mint
        them on the console, not here.
      </p>
    </AppLayout>
  );
}

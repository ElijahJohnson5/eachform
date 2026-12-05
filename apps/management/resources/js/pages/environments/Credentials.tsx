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
  studioBrokers: Credential[];
  issued?: IssuedToken;
}

export default function Credentials({
  org,
  app,
  environment,
  credentials,
  studioBrokers,
  issued,
}: Props) {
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
            A runtime sidecar pulls this environment's signed snapshots and reports what it
            activated with one of these (scope <code className="text-ink">runtime:sync</code>). See
            the{' '}
            <Link
              href={routes.guide(org.slug, app.slug, env)}
              className="font-semibold text-ink underline underline-offset-4"
            >
              integration guide
            </Link>
            .
          </>
        }
      />
      {issued !== undefined && (
        <IssuedSecret
          title={`Credential "${issued.name}" created`}
          label="credential"
          secret={issued.token}
        />
      )}
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="grid gap-6">
          <Section title="Runtime credentials">
            <CredentialTable
              org={org.slug}
              credentials={credentials}
              canRevoke={() => org.can.manageCredentials}
            />
          </Section>
          <Section title="Studio broker credentials">
            <CredentialTable
              org={org.slug}
              credentials={studioBrokers}
              canRevoke={() => org.can.manageCredentials}
            />
          </Section>
        </div>
        <div className="grid gap-4">
          {org.can.manageCredentials ? (
            <Section
              title="Issue a credential"
              description="Choose a credential for a runtime sidecar or the Eachform Studio host backend."
            >
              <Form
                action={routes.runtimeCredentials(org.slug, app.slug, env)}
                method="post"
                className="grid gap-3"
              >
                {({ errors, processing }) => (
                  <>
                    <div className="grid gap-2">
                      <Label htmlFor="credential-name">Name</Label>
                      <Input
                        id="credential-name"
                        name="name"
                        required
                        maxLength={100}
                        placeholder="prod-runtime-1"
                      />
                    </div>
                    <label className="flex items-center gap-2 text-sm">
                      <input name="studio_broker" type="checkbox" value="1" />
                      Issue a Studio broker credential
                    </label>
                    <label className="flex items-center gap-2 text-sm">
                      <input name="guard_reports" type="checkbox" value="1" />
                      Let the broker report this app&apos;s guard rollouts
                    </label>
                    <FieldError message={errors['name']} />
                    <Button type="submit" className="w-fit" disabled={processing}>
                      Issue credential
                    </Button>
                  </>
                )}
              </Form>
            </Section>
          ) : (
            <p className="text-sm text-graphite">
              Owners issue and revoke environment credentials.
            </p>
          )}
          <p className="px-1 text-xs text-graphite">
            Build-worker credentials are platform-wide (not tied to an organization), so operators
            mint them on the console, not here.
          </p>
        </div>
      </div>
    </AppLayout>
  );
}

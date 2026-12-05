import { Form, usePage } from '@inertiajs/react';

import { FieldError, PageHeader, Section } from '@/components/common.tsx';
import { CredentialTable } from '@/components/credential-table.tsx';
import { IssuedSecret } from '@/components/issued-secret.tsx';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { routes } from '@/lib/routes.ts';
import type { Credential, IssuedToken, OrgContext, SharedProps } from '@/types/index.ts';

interface Props {
  org: OrgContext;
  tokens: Credential[];
  owners: Record<string, string>;
  scopes: string[];
  defaultDays: number;
  maxDays: number;
  issued?: IssuedToken;
}

/** Which role grants each token scope: a token never acts beyond its user's role. */
const SCOPE_ROLE: Record<string, keyof OrgContext['can']> = {
  'contracts:write': 'registerContracts',
  'drafts:write': 'pushDrafts',
  'builds:write': 'startBuilds',
  'releases:approve': 'approve',
  'installations:write': 'install',
  'apps:write': 'manageEnvironments',
};

export default function Index({
  org,
  tokens,
  owners,
  scopes,
  defaultDays,
  maxDays,
  issued,
}: Props) {
  const me = usePage<SharedProps>().props.auth?.id;
  const usable = (scope: string) => {
    const ability = SCOPE_ROLE[scope];
    return (
      ability === undefined ||
      org.can[ability] ||
      (scope === 'contracts:write' && org.can.activateContracts)
    );
  };
  return (
    <AppLayout org={org} title="CLI tokens" crumbs={[{ label: 'CLI tokens' }]}>
      <PageHeader
        title="CLI tokens"
        description="For the Eachform CLI and CI. A token is bound to you and this organization, expires, and can never do more than your role."
      />
      {issued !== undefined && (
        <IssuedSecret
          title={`Token "${issued.name}" created`}
          label="token"
          secret={issued.token}
        />
      )}
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <Section title={org.can.manageCredentials ? "Everyone's tokens" : 'Your tokens'}>
          <CredentialTable
            org={org.slug}
            credentials={tokens}
            owners={org.can.manageCredentials ? owners : undefined}
            canRevoke={(credential) => org.can.manageCredentials || credential.user_id === me}
          />
        </Section>
        <Section
          title="Create a token"
          description="Shown once when created; store it in your CI secrets."
        >
          <Form action={routes.tokens(org.slug)} method="post" className="grid gap-4">
            {({ errors, processing }) => (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor="token-name">Name</Label>
                  <Input
                    id="token-name"
                    name="name"
                    required
                    maxLength={100}
                    placeholder="ci-main"
                  />
                  <FieldError message={errors['name']} />
                </div>
                <fieldset className="grid gap-1.5">
                  <legend className="mb-1 text-sm font-semibold">Scopes</legend>
                  {scopes.map((scope) => (
                    <label
                      key={scope}
                      className="flex w-fit items-center gap-2 text-sm has-disabled:text-graphite"
                    >
                      <input
                        type="checkbox"
                        name="scopes[]"
                        value={scope}
                        disabled={!usable(scope)}
                        className="size-4 accent-ink"
                      />
                      <code>{scope}</code>
                      {!usable(scope) && (
                        <span className="text-xs text-graphite">(not allowed by your role)</span>
                      )}
                    </label>
                  ))}
                  <FieldError message={errors['scopes']} />
                </fieldset>
                <div className="grid gap-1.5">
                  <Label htmlFor="token-days">Expires after (days)</Label>
                  <Input
                    id="token-days"
                    name="days"
                    type="number"
                    min={1}
                    max={maxDays}
                    defaultValue={defaultDays}
                    className="w-32"
                  />
                  <FieldError message={errors['days']} />
                </div>
                <Button type="submit" className="w-fit" disabled={processing}>
                  Create token
                </Button>
              </>
            )}
          </Form>
        </Section>
      </div>
    </AppLayout>
  );
}

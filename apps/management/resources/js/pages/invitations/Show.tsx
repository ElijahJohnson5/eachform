import { Form, Link } from '@inertiajs/react';

import { FieldError } from '@/components/common.tsx';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { Role } from '@/types/index.ts';

interface Props {
  token: string;
  organization: string;
  email: string;
  role: Role;
  expiresAt: string;
  signedInAs?: string;
}

/** An invitation's link (security review P3X-1): accept signed in, or create the account. */
export default function Show({ token, organization, email, role, expiresAt, signedInAs }: Props) {
  const base = `/invitations/${encodeURIComponent(token)}`;
  const matches = signedInAs?.toLowerCase() === email.toLowerCase();
  return (
    <main className="flex min-h-screen items-center justify-center bg-muted p-6">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Join {organization}</CardTitle>
          <CardDescription>
            {email} is invited as <strong>{role}</strong>. The invitation expires {expiresAt}.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          {signedInAs !== undefined && matches && (
            <Form action={`${base}/acceptance`} method="post">
              {({ errors, processing }) => (
                <>
                  <Button type="submit" disabled={processing}>
                    Accept as {signedInAs}
                  </Button>
                  <FieldError message={errors['invitation']} />
                </>
              )}
            </Form>
          )}
          {signedInAs !== undefined && !matches && (
            <p className="text-sm text-muted-foreground">
              You are signed in as {signedInAs}. This invitation is for {email}: sign out, then open
              the link again.
            </p>
          )}
          {signedInAs === undefined && (
            <>
              <p className="text-sm">
                Already have an account for {email}?{' '}
                <Link href={`${base}/sign-in`} className="underline">
                  Sign in to accept
                </Link>
                .
              </p>
              <Form action={`${base}/account`} method="post" className="grid gap-3">
                {({ errors, processing }) => (
                  <>
                    <p className="text-sm text-muted-foreground">
                      Or create the account for {email} with your own password:
                    </p>
                    <FieldError message={errors['email']} />
                    <div className="grid gap-1.5">
                      <Label htmlFor="name">Name</Label>
                      <Input id="name" name="name" required maxLength={255} autoComplete="name" />
                      <FieldError message={errors['name']} />
                    </div>
                    <div className="grid gap-1.5">
                      <Label htmlFor="password">Password (at least 12 characters)</Label>
                      <Input
                        id="password"
                        name="password"
                        type="password"
                        required
                        minLength={12}
                        autoComplete="new-password"
                      />
                      <FieldError message={errors['password']} />
                    </div>
                    <div className="grid gap-1.5">
                      <Label htmlFor="password_confirmation">Confirm password</Label>
                      <Input
                        id="password_confirmation"
                        name="password_confirmation"
                        type="password"
                        required
                        autoComplete="new-password"
                      />
                    </div>
                    <Button type="submit" disabled={processing}>
                      Create account and join
                    </Button>
                  </>
                )}
              </Form>
            </>
          )}
        </CardContent>
      </Card>
    </main>
  );
}

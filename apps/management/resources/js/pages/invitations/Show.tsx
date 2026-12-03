import { Form, Head, Link } from '@inertiajs/react';

import { FieldError } from '@/components/common.tsx';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { AuthFrame } from '@/layouts/auth-frame.tsx';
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
    <AuthFrame>
      <Head title={`Join ${organization}`} />
      <div className="grid gap-2">
        <h1 className="text-[1.65rem] leading-tight font-bold tracking-[-0.02em]">
          Join {organization}
        </h1>
        <p className="text-graphite">
          <span className="font-semibold text-ink">{email}</span> is invited as{' '}
          <Badge variant="outline">{role}</Badge>. The invitation expires {expiresAt}.
        </p>
      </div>

      {signedInAs !== undefined && matches && (
        <Form action={`${base}/acceptance`} method="post" className="grid gap-2">
          {({ errors, processing }) => (
            <>
              <Button type="submit" size="lg" disabled={processing}>
                Accept as {signedInAs}
              </Button>
              <FieldError message={errors['invitation']} />
            </>
          )}
        </Form>
      )}
      {signedInAs !== undefined && !matches && (
        <p className="rounded-md border-l-3 border-drift bg-drift-soft px-4 py-3 text-sm">
          You are signed in as {signedInAs}. This invitation is for {email}: sign out, then open the
          link again.
        </p>
      )}
      {signedInAs === undefined && (
        <>
          <p className="rounded-md border border-rule bg-surface px-4 py-3 text-sm">
            Already have an account for {email}?{' '}
            <Link href={`${base}/sign-in`} className="font-semibold underline underline-offset-4">
              Sign in to accept
            </Link>
          </p>
          <Form action={`${base}/account`} method="post" className="grid gap-4">
            {({ errors, processing }) => (
              <>
                <p className="text-sm text-graphite">
                  Or create the account for {email} with your own password:
                </p>
                <FieldError message={errors['email']} />
                <div className="grid gap-2">
                  <Label htmlFor="name">Name</Label>
                  <Input id="name" name="name" required maxLength={255} autoComplete="name" />
                  <FieldError message={errors['name']} />
                </div>
                <div className="grid gap-2">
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
                <div className="grid gap-2">
                  <Label htmlFor="password_confirmation">Confirm password</Label>
                  <Input
                    id="password_confirmation"
                    name="password_confirmation"
                    type="password"
                    required
                    autoComplete="new-password"
                  />
                </div>
                <Button type="submit" size="lg" disabled={processing}>
                  Create account and join
                </Button>
              </>
            )}
          </Form>
        </>
      )}
    </AuthFrame>
  );
}

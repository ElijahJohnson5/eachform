import { Form, Head } from '@inertiajs/react';

import { FieldError } from '@/components/common.tsx';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { AuthFrame } from '@/layouts/auth-frame.tsx';

export default function Login() {
  return (
    <AuthFrame>
      <Head title="Sign in" />
      <div className="grid gap-1.5">
        <h1 className="text-[1.65rem] leading-tight font-bold tracking-[-0.02em]">Sign in</h1>
        <p className="text-graphite">To the Adaptive management console.</p>
      </div>
      <Form action="/login" method="post" className="grid gap-5">
        {({ errors, processing }) => (
          <>
            <div className="grid gap-2">
              <Label htmlFor="email">Email</Label>
              <Input
                id="email"
                name="email"
                type="email"
                autoComplete="username"
                required
                className="h-10"
                aria-invalid={errors.email !== undefined}
              />
              <FieldError message={errors.email} />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="password">Password</Label>
              <Input
                id="password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
                className="h-10"
                aria-invalid={errors.password !== undefined}
              />
              <FieldError message={errors.password} />
            </div>
            <Button type="submit" size="lg" disabled={processing}>
              {processing ? 'Signing in…' : 'Sign in'}
            </Button>
          </>
        )}
      </Form>
      <p className="text-sm text-graphite">
        New here? An owner of your organization sends you an invitation link.
      </p>
    </AuthFrame>
  );
}

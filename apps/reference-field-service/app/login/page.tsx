import type { Metadata } from 'next';
import { redirect } from 'next/navigation';

import { getCurrentActor } from '../../src/server/auth/current-actor.ts';
import { LoginForm } from './login-form.tsx';

export const metadata: Metadata = { title: 'Sign in' };

export default async function LoginPage() {
  if ((await getCurrentActor()) !== null) redirect('/jobs');
  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-sm rounded-lg border border-slate-200 bg-white p-8 shadow-sm">
        <h1 className="text-xl font-semibold">Sign in to FieldOps</h1>
        <p className="mt-1 mb-6 text-sm text-slate-600">Use your work email and password.</p>
        <LoginForm />
      </div>
    </main>
  );
}

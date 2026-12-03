'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

import { login, SESSION_COOKIE, SESSION_TTL_SECONDS } from '../../src/server/auth/sessions.ts';
import { getDb } from '../../src/server/db/client.ts';

export interface LoginState {
  readonly error?: string;
  readonly email?: string;
}

function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value : '';
}

// Server actions only accept same-origin POSTs (Next.js compares Origin with Host), and the
// session cookie is SameSite=Lax and httpOnly.
export async function loginAction(_previous: LoginState, formData: FormData): Promise<LoginState> {
  const email = field(formData, 'email');
  const password = field(formData, 'password');
  const result = email === '' || password === '' ? null : await login(getDb(), email, password);
  if (result === null) return { error: 'Incorrect email or password.', email };

  (await cookies()).set(SESSION_COOKIE, result.sessionToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });
  return redirect('/jobs');
}

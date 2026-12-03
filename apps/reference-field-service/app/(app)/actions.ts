'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

import { deleteSession, SESSION_COOKIE } from '../../src/server/auth/sessions.ts';
import { getDb } from '../../src/server/db/client.ts';

export async function logoutAction(): Promise<never> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token !== undefined) await deleteSession(getDb(), token);
  jar.delete(SESSION_COOKIE);
  redirect('/login');
}

'use server';

import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

import {
  deleteSession,
  SESSION_COOKIE,
  switchSessionTenant,
} from '../../src/server/auth/sessions.ts';
import { getDb } from '../../src/server/db/client.ts';

export async function logoutAction(): Promise<never> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token !== undefined) await deleteSession(getDb(), token);
  jar.delete(SESSION_COOKIE);
  redirect('/login');
}

// Like every server action, a same-origin POST only (Next.js compares Origin with Host). The
// requested organization is a choice, not a claim: the switch happens only if the session's user
// is a member there, and everything after it, Studio included, re-resolves from the session.
export async function switchOrganizationAction(formData: FormData): Promise<never> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const tenantId = formData.get('tenantId');
  if (token === undefined) redirect('/login');
  if (typeof tenantId === 'string') await switchSessionTenant(getDb(), token, tenantId);
  // Drop every page the browser cached for the previous organization.
  revalidatePath('/', 'layout');
  redirect('/jobs');
}

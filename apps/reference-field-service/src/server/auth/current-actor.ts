import 'server-only';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { cache } from 'react';

import { getDb } from '../db/client.ts';
import type { Actor } from './actor.ts';
import { resolveSession, SESSION_COOKIE } from './sessions.ts';

/** The signed-in actor for the current page or server action (once per request). */
export const getCurrentActor: () => Promise<Actor | null> = cache(async () => {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return token === undefined ? null : resolveSession(getDb(), token);
});

/** The signed-in actor, or a redirect to the login page. */
export async function requireActor(): Promise<Actor> {
  const actor = await getCurrentActor();
  if (actor === null) redirect('/login');
  return actor;
}

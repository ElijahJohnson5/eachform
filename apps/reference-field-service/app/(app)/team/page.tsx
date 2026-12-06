import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { requireActor } from '../../../src/server/auth/current-actor.ts';
import { getDb } from '../../../src/server/db/client.ts';
import { canSeeTeam } from '../../../src/server/jobs/permissions.ts';
import { listPeopleForActor } from '../../../src/server/people.ts';
import { roleLabel } from '../../../src/ui/format.ts';

export const metadata: Metadata = { title: 'Team' };

// Supervisors and admins: who is in the organization. Checked here on every request, whatever
// the menu shows (an organization's menu may hide this link; it never opens the page to anyone
// else).
export default async function TeamPage() {
  const actor = await requireActor();
  if (!canSeeTeam(actor.role)) notFound();
  const people = await listPeopleForActor(getDb(), actor);
  return (
    <>
      <h1 className="text-2xl font-semibold">Team</h1>
      <ul className="mt-6 divide-y divide-slate-100 rounded-lg border border-slate-200 bg-white">
        {people.map((person) => (
          <li key={person.id} className="flex items-center justify-between gap-4 px-4 py-3 text-sm">
            <span className="font-medium text-slate-900">{person.name}</span>
            <span className="text-slate-600">{roleLabel(person.role)}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

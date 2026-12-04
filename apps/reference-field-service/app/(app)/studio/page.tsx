import { notFound } from 'next/navigation';

import { requireActor } from '../../../src/server/auth/current-actor.ts';
import { StudioWorkspace } from './studio-workspace.tsx';

export const metadata = { title: 'Eachform Studio' };

export default async function StudioPage() {
  const actor = await requireActor();
  if (actor.role !== 'admin') notFound();

  return (
    <section className="mx-auto max-w-2xl space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Eachform Studio</h1>
        <p className="mt-2 text-sm text-slate-600">
          Check your workspace connection and save a sample feature draft.
        </p>
      </header>
      <StudioWorkspace key={`${actor.tenantId}:${actor.userId}`} />
    </section>
  );
}

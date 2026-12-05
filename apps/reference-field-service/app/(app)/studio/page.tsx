import { STUDIO_INSTANCE_HEADER, studioInstanceFor } from '@eachform/server/studio';
import { StudioWorkspace } from '@eachform/studio';
import { notFound } from 'next/navigation';

import { requireActor } from '../../../src/server/auth/current-actor.ts';
import { trustedContextFor } from '../../../src/server/eachform-context.ts';
import { studioAuthoringFeatures } from '../../../src/server/studio-authoring.ts';
import { fieldOpsComponents } from '../../../src/ui/eachform-components.tsx';

export const metadata = { title: 'Eachform Studio' };

export default async function StudioPage() {
  const actor = await requireActor();
  if (actor.role !== 'admin') notFound();

  const instance = {
    header: STUDIO_INSTANCE_HEADER,
    value: studioInstanceFor(trustedContextFor(actor)),
  };
  return (
    <section className="mx-auto max-w-5xl space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Eachform Studio</h1>
        <p className="mt-2 text-sm text-slate-600">
          Preview the revisions your provider offers, request one for your organization, and restore
          an earlier one. Where it is set up, ask Studio to change an installed feature and preview
          the draft.
        </p>
      </header>
      {/* Keyed and bound to the organization it is rendered for: after a switch the workspace
          starts over, and a tab still showing the old one is refused by the relay. */}
      <StudioWorkspace
        key={`${actor.tenantId}:${actor.userId}`}
        instance={instance}
        authoring={studioAuthoringFeatures()}
        provider="FieldOps"
        roles={{
          admin: 'administrators',
          supervisor: 'supervisors',
          technician: 'technicians',
        }}
        components={fieldOpsComponents}
      />
    </section>
  );
}

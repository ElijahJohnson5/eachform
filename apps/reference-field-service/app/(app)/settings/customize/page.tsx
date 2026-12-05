import { EachformStudio } from '@eachform/studio';
import { notFound } from 'next/navigation';

import { requireActor } from '../../../../src/server/auth/current-actor.ts';
import { studioOptionsFor } from '../../../../src/server/studio-options.ts';
import { fieldOpsComponents } from '../../../../src/ui/eachform-components.tsx';

export const metadata = { title: 'Customize FieldOps' };

/** Studio as a settings page (page mode); the drawer in the layout opens it anywhere else. */
export default async function CustomizePage() {
  const actor = await requireActor();
  if (actor.role !== 'admin') notFound();
  return (
    <EachformStudio
      key={`${actor.tenantId}:${actor.userId}`}
      mode="page"
      {...studioOptionsFor(actor)}
      components={fieldOpsComponents}
    />
  );
}

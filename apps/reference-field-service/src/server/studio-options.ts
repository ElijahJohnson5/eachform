import 'server-only';
import { studioInstanceFor } from '@eachform/server/studio';

import type { Actor } from './auth/actor.ts';
import { trustedContextFor } from './eachform-context.ts';
import { studioAuthoringFeatures } from './studio-authoring.ts';

/**
 * What both Studio placements get from FieldOps: the relay binding for this organization and
 * user (a tab still showing another one is refused by the relay), our product and role names,
 * and the features Studio may draft changes to here. Admins only open Studio.
 */
export function studioOptionsFor(actor: Actor) {
  return {
    instance: studioInstanceFor(trustedContextFor(actor)),
    provider: 'FieldOps',
    roles: { admin: 'administrators', supervisor: 'supervisors', technician: 'technicians' },
    authoringFeatures: studioAuthoringFeatures(),
  } as const;
}

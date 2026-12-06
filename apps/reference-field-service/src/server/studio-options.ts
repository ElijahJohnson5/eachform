import 'server-only';
import { studioInstanceFor } from '@eachform/server/studio';

import type { Actor } from './auth/actor.ts';
import { trustedContextFor } from './eachform-context.ts';

/**
 * What both Studio placements get from FieldOps: the relay binding for this organization and
 * user (a tab still showing another one is refused by the relay) and our product and role names.
 */
export function studioOptionsFor(actor: Actor) {
  return {
    instance: studioInstanceFor(trustedContextFor(actor)),
    provider: 'FieldOps',
    roles: { admin: 'administrators', supervisor: 'supervisors', technician: 'technicians' },
    // Feature pages live at /custom/<path> (a child page under its parent's, ADR-0039); a draft's
    // page opens there with ?eachform-preview=.
    draftPagePath: '/custom/{path}',
  } as const;
}

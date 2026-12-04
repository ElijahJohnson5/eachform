import 'server-only';
import type { ResolvedContext } from '@eachform/server';

import type { Actor } from './auth/actor.ts';

export function trustedContextFor(actor: Actor): ResolvedContext<Actor> {
  return {
    tenantId: actor.tenantExternalId,
    actor: { id: actor.userId, roles: [actor.role] },
    host: actor,
  };
}

export function appOrigin(): string {
  return process.env['APP_ORIGIN'] ?? 'http://localhost:3000';
}

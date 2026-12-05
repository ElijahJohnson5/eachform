/**
 * Who is using Studio, as the host decides it: the host's `resolveAuthor` returns the trusted
 * context of a currently authorized administrator, and optionally whether that person may publish
 * (make a change live for the organization, or restore an earlier revision). Both come from the
 * host session on every request; nothing the browser sends can raise them.
 */
import { createHash } from 'node:crypto';

import type { TrustedContext } from './context.ts';

/**
 * What `resolveAuthor` may return besides a bare {@link TrustedContext}: the context and the
 * person's publisher eligibility. `canPublish` defaults to `true`, so a host that returns only a
 * context keeps today's behavior (whoever may author may publish).
 */
export interface StudioAuthor {
  readonly context: TrustedContext;
  /** Whether this person may publish and restore. Re-checked by the relay on every publish. */
  readonly canPublish?: boolean;
}

/** A resolved author, normalized. */
export interface ResolvedAuthor {
  readonly context: TrustedContext;
  readonly canPublish: boolean;
}

/** Normalizes what the host's `resolveAuthor` returned; `null` for no author. */
export function resolvedAuthor(value: TrustedContext | StudioAuthor | null): ResolvedAuthor | null {
  if (value === null || typeof value !== 'object') return null;
  if ('context' in value) {
    // Only a literal `false` withholds publishing; anything else from a host keeps the default.
    return { context: value.context, canPublish: value.canPublish !== false };
  }
  return { context: value, canPublish: true };
}

/**
 * The opaque id of a Studio page rendered for this tenant and actor. Render it into the page (or
 * let Studio take it from the `capabilities` answer) and send it back in `STUDIO_INSTANCE_HEADER`:
 * when the host session has since moved to another tenant or actor (a switch or sign-in in another
 * tab), the relay answers 409 `studio_context_changed` instead of acting for the new one. It
 * grants nothing: tenant and actor always come from `resolveAuthor`.
 */
export function studioInstanceFor(context: TrustedContext): string {
  return createHash('sha256')
    .update(JSON.stringify(['eachform-studio-instance-v1', context.tenantId, context.actor.id]))
    .digest('base64url');
}

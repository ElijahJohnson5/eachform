/**
 * Audit of the submit route (WP-P2R finding 8): one protocol `submit-audit-event` per record write
 * and per refusal after the user was identified, to the host's `onSubmitAudit`. Action calls are
 * audited separately (`action-audit-event` through `onAudit`), so a host whose `onAudit` expects
 * action events only keeps working, and both sinks are validated protocol documents.
 *
 * Identity comes from the session; slot, feature, panel, trigger and record are recorded only
 * once found in the server's configuration and the runtime's authenticated resolution. Never
 * values.
 */

import { validateValue } from '@eachform/protocol';
import type { SubmitAuditEvent } from '@eachform/protocol';

import type { TrustedContext } from './context.ts';
import { describeError } from './logger.ts';
import type { EachformLogger } from './logger.ts';

/** Receives one protocol `submit-audit-event` per record write or refused submit. */
export type SubmitAuditSink = (event: SubmitAuditEvent) => void | Promise<void>;

/** What the route has established so far about one submit. */
export class SubmitTrail {
  context: TrustedContext | undefined;
  /** The slot, or for a page form the page surface. */
  slot: string | undefined;
  /** The page slug, for a page form. */
  page: string | undefined;
  idempotencyKey: string | undefined;
  feature: string | undefined;
  panelId: string | undefined;
  trigger: SubmitAuditEvent['trigger'];
  record: SubmitAuditEvent['record'];
}

/** Identity fields for logs: only once the session established them. */
export function actorFields(trail: SubmitTrail): Readonly<Record<string, string>> {
  return trail.context ? { tenantId: trail.context.tenantId, actorId: trail.context.actor.id } : {};
}

/**
 * Emits one event for `trail` (nothing before the user and a registered slot are known). A
 * throwing or invalid sink is logged and never changes the answer.
 */
export async function auditSubmit(
  deps: {
    readonly appId: string;
    readonly environment: string;
    readonly logger: Required<EachformLogger>;
    readonly onSubmitAudit?: SubmitAuditSink | undefined;
  },
  trail: SubmitTrail,
  traceId: string,
  outcome: SubmitAuditEvent['outcome'],
  code?: string,
): Promise<void> {
  const { context, slot, idempotencyKey } = trail;
  if (!deps.onSubmitAudit || !context || slot === undefined || idempotencyKey === undefined) {
    return;
  }
  const event: SubmitAuditEvent = {
    appId: deps.appId,
    environment: deps.environment,
    tenantId: context.tenantId,
    actorId: context.actor.id,
    slot,
    ...(trail.page === undefined ? {} : { page: trail.page }),
    ...(trail.feature === undefined ? {} : { feature: trail.feature }),
    ...(trail.panelId === undefined ? {} : { panelId: trail.panelId }),
    ...(trail.trigger === undefined ? {} : { trigger: trail.trigger }),
    ...(trail.record === undefined ? {} : { record: trail.record }),
    idempotencyKey,
    outcome,
    ...(code === undefined ? {} : { code }),
    traceId,
    at: new Date().toISOString(),
  };
  try {
    validateValue('submit-audit-event', event);
    await deps.onSubmitAudit(event);
  } catch (error) {
    deps.logger.error('eachform.submit.audit_failed', {
      traceId,
      outcome,
      detail: describeError(error),
    });
  }
}

import 'server-only';
import type { ActionAuditEvent } from '@eachform/server';
import { and, asc, eq } from 'drizzle-orm';

import { getDb, type Database } from '../db/client.ts';
import { actionAuditEvents, type ActionAuditRow } from '../db/schema.ts';

/**
 * Appends one host action call to the audit log (`action_audit_events`): who, what, when, how it
 * ended. The event carries a digest of the input, never the input itself.
 */
export async function recordActionAudit(event: ActionAuditEvent): Promise<void> {
  await getDb()
    .insert(actionAuditEvents)
    .values({
      tenantExternalId: event.tenantId,
      actorId: event.actorId,
      action: event.action,
      actionVersion: event.actionVersion,
      trigger: event.trigger ?? null,
      inputDigest: event.inputDigest,
      idempotencyKey: event.idempotencyKey,
      outcome: event.outcome,
      code: event.code ?? null,
      traceId: event.traceId,
      diagnosticId: event.diagnosticId ?? null,
      durationMs: event.durationMs ?? null,
      occurredAt: new Date(event.at),
    });
}

/** An organization's audit log for one action, oldest first. */
export async function listActionAudit(
  db: Database,
  tenantExternalId: string,
  action: string,
): Promise<ActionAuditRow[]> {
  return db
    .select()
    .from(actionAuditEvents)
    .where(
      and(
        eq(actionAuditEvents.tenantExternalId, tenantExternalId),
        eq(actionAuditEvents.action, action),
      ),
    )
    .orderBy(asc(actionAuditEvents.id));
}

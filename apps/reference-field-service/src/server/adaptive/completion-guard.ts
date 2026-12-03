import 'server-only';
import { beforeComplete, trustedContextFor, type CompletionSnapshot } from '../adaptive.ts';
import type { Actor } from '../auth/actor.ts';
import type { Transaction } from '../db/client.ts';
import type { Job } from '../db/schema.ts';
import { CompletionBlockedError, CompletionUnavailableError } from '../jobs/errors.ts';
import { readJobEvidence } from '../jobs/evidence.ts';

/**
 * Runs the `job.beforeComplete` guards installed for the actor's organization. Call it inside
 * the completion transaction, after the app's own checks, while the job row is locked.
 *
 * Why inside the lock (spec §4.3): the snapshot must describe exactly the state the completion
 * commits. The evidence writers take the same row lock and the records are insert-only, so
 * nothing the guard saw can change before this transaction commits, and a completion can't slip
 * through on evidence read before a concurrent change. Reading evidence before locking would
 * open a check-then-act gap.
 *
 * @throws CompletionBlockedError if a guard denied
 * @throws CompletionUnavailableError if no valid decision exists (fail closed: runtime down,
 *   bad signature, timeout, invalid input, guard trap, ...)
 */
export async function assertCompletionAllowed(
  tx: Transaction,
  actor: Actor,
  job: Job,
): Promise<void> {
  const evidence = await readJobEvidence(tx, job);
  const snapshot: CompletionSnapshot = {
    job: { id: job.id, kind: job.kind, valueCents: job.valueCents, status: job.status },
    evidence: {
      verifiedPhotoRefs: evidence.verifiedPhotoIds.map((id) => ({ id })),
      checklistComplete: evidence.checklist !== null,
      supervisorApproval:
        evidence.approval === null
          ? null
          : { approved: true, approverId: evidence.approval.approvedBy },
    },
  };
  const decision = await beforeComplete.evaluate(snapshot, { context: trustedContextFor(actor) });
  if (decision.allowed) return;
  if (decision.outcome === 'denied') {
    const reasons = decision.reasons.map((reason) => ({
      feature: reason.feature,
      code: reason.reasonCode ?? 'blocked',
      message: reason.message ?? 'Blocked by a completion rule.',
    }));
    throw new CompletionBlockedError(job.id, reasons, decision.traceId);
  }
  throw new CompletionUnavailableError(job.id, decision.unavailable.kind, decision.traceId);
}

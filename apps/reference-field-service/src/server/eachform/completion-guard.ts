import 'server-only';
import type { Actor } from '../auth/actor.ts';
import type { Transaction } from '../db/client.ts';
import type { Job } from '../db/schema.ts';
import { readJobEvidence } from '../jobs/evidence.ts';
import { enforceCompletion } from './guard-enforcement.ts';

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
 * @throws GuardDeniedError (`completion_blocked`, 422) if a guard denied
 * @throws GuardUnavailableError (`completion_unavailable`, 503) if no valid decision exists
 *   (fail closed: runtime down, bad signature, timeout, invalid input, guard trap, ...), or, for
 *   an organization whose guard is enforced through a guard fleet, if its enforcement state or
 *   the evaluation receipt refuses (`GuardFenceError`, ADR-0021; see `guard-enforcement.ts`)
 */
export async function assertCompletionAllowed(
  tx: Transaction,
  actor: Actor,
  job: Job,
): Promise<void> {
  const evidence = await readJobEvidence(tx, job);
  await enforceCompletion(tx, actor, job, {
    job: { id: job.id, kind: job.kind, valueCents: job.valueCents, status: job.status },
    evidence: {
      verifiedPhotoRefs: evidence.verifiedPhotoIds.map((id) => ({ id })),
      checklistComplete: evidence.checklist !== null,
      supervisorApproval:
        evidence.approval === null
          ? null
          : { approved: true, approverId: evidence.approval.approvedBy },
    },
  });
}

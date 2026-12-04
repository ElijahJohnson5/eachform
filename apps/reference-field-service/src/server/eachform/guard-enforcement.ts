import 'server-only';
import { createHash, randomBytes } from 'node:crypto';

import { GuardFenceError, checkReceipt } from '@eachform/server';
import type { AttestationClaims, GuardCallOptions, GuardReceipt } from '@eachform/server';
import { and, eq } from 'drizzle-orm';

import type { Actor } from '../auth/actor.ts';
import type { Transaction } from '../db/client.ts';
import {
  guardCompletionReceipts,
  guardEnforcement,
  guardReadiness,
  type GuardEnforcement,
  type Job,
} from '../db/schema.ts';
import { trustedContextFor } from '../eachform-context.ts';
import { beforeComplete, eachform } from '../eachform.ts';
import { FENCE_DETAIL } from './fence-detail.ts';

/**
 * The completion barrier for organizations whose `job.beforeComplete` guard is enforced through a
 * guard fleet (ADR-0021; state in `guard_enforcement`, migration 0008).
 *
 * 1. Admission: read the organization's enforcement row (no lock). No row: the plain guard call,
 *    as before. Not `open`: refused before anything is evaluated.
 * 2. Evaluation on one fleet member ({@link memberFor}), outside any lock on the row. An allowed
 *    decision carries the member's evaluation receipt.
 * 3. Commit check: lock the row `FOR SHARE` (a rollout step locks it `FOR UPDATE`, so it waits for
 *    this transaction, or this one waits for it) and refuse unless the state, generation floor and
 *    guard set are exactly what was admitted, and the receipt proves the member, unrestarted since
 *    it attested readiness, allowed exactly this request with that guard set at that generation
 *    or later, recently and within its lease. The receipt is then recorded: it authorizes at most
 *    one completion.
 */

/** The hook enforced through the fleet. */
export const ENFORCED_HOOK = 'job.beforeComplete';
/** Oldest acceptable receipt (it is issued during this transaction's evaluation). */
export const RECEIPT_MAX_AGE_MS = 30_000;

export { FENCE_DETAIL } from './fence-detail.ts';
export type FenceReason = keyof typeof FENCE_DETAIL;

/** The organization's enforcement row for `hook`, optionally locked. */
export async function readEnforcement(
  tx: Transaction,
  tenantId: string,
  hook: string,
  lock?: 'share' | 'update',
): Promise<GuardEnforcement | undefined> {
  const query = tx
    .select()
    .from(guardEnforcement)
    .where(and(eq(guardEnforcement.tenantId, tenantId), eq(guardEnforcement.hook, hook)));
  const [row] = await (lock === undefined ? query : query.for(lock));
  return row;
}

/**
 * The fleet member that evaluates a job's completion: fixed per job (the first four bytes of
 * sha256(job id), modulo the fleet size), so the load spreads over the fleet and a retry goes to
 * the same member. A member that is down or not ready refuses its jobs; nothing fails over to a
 * member the rollout did not prove ready.
 */
export function memberFor(jobId: string, fleet: readonly string[]): string {
  const digest = createHash('sha256').update(jobId).digest();
  const member = fleet[digest.readUInt32BE(0) % fleet.length];
  if (member === undefined) throw new TypeError('empty guard fleet');
  return member;
}

/** A refusal: logged for operators with the diagnostic, shown to users with the fixed detail. */
export function fence(reason: FenceReason, traceId: string, diagnostic: string): GuardFenceError {
  console.warn(
    JSON.stringify({ event: 'fieldservice.completion.fenced', reason, traceId, diagnostic }),
  );
  return new GuardFenceError(
    ENFORCED_HOOK,
    traceId,
    FENCE_DETAIL[reason],
    `${reason}: ${diagnostic}`,
    'completion_unavailable',
  );
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A receipt to check against the locked enforcement state. */
export interface ReceiptCheck {
  readonly tenantExternalId: string;
  readonly member: string;
  readonly receipt: GuardReceipt;
  readonly traceId: string;
  readonly nowMs: number;
}

/**
 * Whether `check.receipt` may authorize a completion under `state` (locked by the caller):
 * verified under the fleet key, matching every requirement of {@link checkReceipt} against the
 * active guard set and floor and the member's recorded readiness, and never used before.
 */
export async function checkCompletionReceipt(
  tx: Transaction,
  state: GuardEnforcement,
  check: ReceiptCheck,
): Promise<
  | { readonly ok: true; readonly claims: AttestationClaims }
  | { readonly ok: false; readonly reason: string }
> {
  if (state.state !== 'open' || state.guardSet === null) {
    return { ok: false, reason: `enforcement is ${state.state}` };
  }
  if (!state.fleet.includes(check.member)) {
    return { ok: false, reason: `${check.member} is not in the fleet` };
  }
  const [ready] = await tx
    .select()
    .from(guardReadiness)
    .where(
      and(
        eq(guardReadiness.tenantId, state.tenantId),
        eq(guardReadiness.hook, state.hook),
        eq(guardReadiness.member, check.member),
      ),
    );
  if (ready === undefined) {
    return { ok: false, reason: `${check.member} has not attested readiness` };
  }
  const claims = eachform.openGuardAttestation(check.member, check.receipt.token);
  if (claims === undefined) return { ok: false, reason: 'the receipt does not verify' };
  const problem = checkReceipt(claims, {
    appId: eachform.appId,
    environment: eachform.environment,
    tenant: check.tenantExternalId,
    hook: state.hook,
    guardSet: state.guardSet,
    minGeneration: state.generation,
    nowMs: check.nowMs,
    maxAgeMs: RECEIPT_MAX_AGE_MS,
    requestSha256: check.receipt.requestSha256,
    traceId: check.traceId,
    instance: ready.instance,
    boot: ready.boot,
  });
  if (problem !== undefined) return { ok: false, reason: problem };
  const [used] = await tx
    .select({ at: guardCompletionReceipts.createdAt })
    .from(guardCompletionReceipts)
    .where(eq(guardCompletionReceipts.receiptSha256, sha256(check.receipt.token)));
  if (used !== undefined)
    return { ok: false, reason: 'the receipt already authorized a completion' };
  return { ok: true, claims };
}

/** The guard input of a completion (as `beforeComplete` declares it). */
export type CompletionInput = Parameters<typeof beforeComplete.assertAllowed>[0];

/**
 * Evaluates the completion guard for `job` and, for an organization enforced through the fleet,
 * proves and records the receipt (see the module comment). Call it inside the completion
 * transaction, with the job row locked, after the app's own checks.
 *
 * @throws GuardDeniedError / GuardUnavailableError as the plain guard call
 * @throws GuardFenceError (`completion_unavailable`, 503) when the enforcement state refuses
 */
export async function enforceCompletion(
  tx: Transaction,
  actor: Actor,
  job: Job,
  input: CompletionInput,
): Promise<void> {
  const context = trustedContextFor(actor);
  const admitted = await readEnforcement(tx, actor.tenantId, ENFORCED_HOOK);
  if (admitted === undefined) {
    await beforeComplete.assertAllowed(input, { context });
    return;
  }
  const traceId = randomBytes(16).toString('hex');
  if (admitted.state !== 'open') {
    const why = admitted.message === null ? '' : `: ${admitted.message}`;
    throw fence(admitted.state, traceId, `enforcement is ${admitted.state}${why}`);
  }
  const member = memberFor(job.id, admitted.fleet);
  const options: GuardCallOptions = { context, member, traceId };
  const decision = await beforeComplete.assertAllowed(input, options);

  const current = await readEnforcement(tx, actor.tenantId, ENFORCED_HOOK, 'share');
  if (
    current === undefined ||
    current.state !== 'open' ||
    current.generation !== admitted.generation ||
    current.guardSet !== admitted.guardSet
  ) {
    const now =
      current === undefined ? 'removed' : `${current.state} at generation ${current.generation}`;
    throw fence('changed', traceId, `admitted at generation ${admitted.generation}, now ${now}`);
  }
  const receipt = decision.source === 'runtime' ? decision.receipt : undefined;
  if (receipt === undefined) throw fence('unconfirmed', traceId, `${member} sent no receipt`);
  const checked = await checkCompletionReceipt(tx, current, {
    tenantExternalId: actor.tenantExternalId,
    member,
    receipt,
    traceId,
    nowMs: Date.now(),
  });
  if (!checked.ok) throw fence('unconfirmed', traceId, `${member}: ${checked.reason}`);
  const inserted = await tx
    .insert(guardCompletionReceipts)
    .values({
      receiptSha256: sha256(receipt.token),
      tenantId: actor.tenantId,
      jobId: job.id,
      hook: ENFORCED_HOOK,
      member,
      instance: String(checked.claims['instance']),
      boot: String(checked.claims['boot']),
      generation: Number(checked.claims['generation']),
      guardSet: String(checked.claims['guardSet']),
      traceId,
      receipt: receipt.token,
      completedBy: actor.userId,
    })
    .onConflictDoNothing()
    .returning({ sha: guardCompletionReceipts.receiptSha256 });
  if (inserted.length === 0) {
    throw fence('unconfirmed', traceId, `${member}: the receipt already authorized a completion`);
  }
}

// The completion barrier of a guard enforced through a fleet (ADR-0021), against two signing fake
// runtimes (`fleet.a`, `fleet.b`) that attest like the runtime: receipts, restarts, stale guard
// sets and generations, replays, organizations without enforcement, and a completion in flight
// while the rules change (a latch, not a sleep).
import { GuardFenceError, guardSetDigest } from '@eachform/server';
import { decisions, useManualDeadlines, useRealDeadlines } from '@eachform/server/testing';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { actorFor, readJob, useSeededDatabase } from '../../test/db.ts';
import { fakeRuntime, fleet } from '../../test/eachform-env.ts';
import { getDb } from '../db/client.ts';
import { guardCompletionReceipts, guardEnforcement } from '../db/schema.ts';
import { JOBS, TENANTS, USERS } from '../db/seed-data.ts';
import { completeJob } from '../jobs/complete-job.ts';
import {
  ENFORCED_HOOK,
  FENCE_DETAIL,
  checkCompletionReceipt,
  memberFor,
  readEnforcement,
} from './guard-enforcement.ts';
import { activate, attest, stage, suspend } from './guard-rollout.ts';

useSeededDatabase();

const R1 = [{ feature: 'installation-compliance', artifact: `sha256:${'11'.repeat(32)}` }];
const R2 = [{ feature: 'installation-compliance', artifact: `sha256:${'22'.repeat(32)}` }];
const TARGET = { tenant: 'tenant-a', hook: ENFORCED_HOOK, operator: 'test' } as const;
/** Routed to member b and to member a (memberFor over [a, b]). */
const ON_B = JOBS.acmeCommercialHigh;
const ON_A = JOBS.acmeStandardHigh;

/** Both members serve `guards` at `generation`; staged, attested and activated. */
async function enroll(guards = R1, generation = 3): Promise<void> {
  for (const member of [fleet.a, fleet.b]) {
    member.generation = generation;
    member.attestation.guards = () => guards;
  }
  const db = getDb();
  expect((await stage(db, TARGET, { generation, guards })).ok).toBe(true);
  expect((await attest(db, TARGET)).ok).toBe(true);
  expect((await activate(db, TARGET)).ok).toBe(true);
}

async function receipts() {
  return getDb().select().from(guardCompletionReceipts);
}

async function refusal(promise: Promise<unknown>): Promise<GuardFenceError> {
  const error: unknown = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof GuardFenceError))
    throw new Error(`expected a fence, got ${String(error)}`);
  return error;
}

describe('completion through the guard fleet', () => {
  it('routes each job to its member and records the receipt with the completion', async () => {
    expect([memberFor(ON_B.id, ['a', 'b']), memberFor(ON_A.id, ['a', 'b'])]).toEqual(['b', 'a']);
    await enroll();
    const admin = await actorFor(USERS.acmeAdmin);
    await completeJob(admin, ON_B.id);
    await completeJob(admin, ON_A.id);
    expect([fleet.a.calls.length, fleet.b.calls.length, fakeRuntime.calls.length]).toEqual([
      1, 1, 0,
    ]);
    const rows = await receipts();
    expect(rows.map((r) => [r.jobId, r.member, r.generation, r.guardSet, r.completedBy])).toEqual(
      expect.arrayContaining([
        [ON_B.id, 'b', 3, guardSetDigest(R1), USERS.acmeAdmin.id],
        [ON_A.id, 'a', 3, guardSetDigest(R1), USERS.acmeAdmin.id],
      ]),
    );
    expect(rows.find((r) => r.member === 'b')?.boot).toBe(fleet.b.attestation.boot);
    expect((await readJob(ON_B.id)).status).toBe('completed');
  });

  it('leaves organizations without enforcement on the plain guard call', async () => {
    await enroll();
    const birch = await actorFor(USERS.birchSupervisor);
    await completeJob(birch, JOBS.birchStandard.id);
    expect([fakeRuntime.calls.length, fleet.a.calls.length + fleet.b.calls.length]).toEqual([1, 0]);
    expect(await receipts()).toEqual([]);
  });

  it('refuses a member that restarted until it attests again', async () => {
    await enroll();
    const admin = await actorFor(USERS.acmeAdmin);
    fleet.b.attestation.restart();
    const error = await refusal(completeJob(admin, ON_B.id));
    expect([error.status, error.code, error.detail]).toEqual([
      503,
      'completion_unavailable',
      FENCE_DETAIL.unconfirmed,
    ]);
    expect(error.decision.source === 'sdk' && error.decision.detail).toBe(
      'unconfirmed: b: the member restarted or is another instance since it attested readiness',
    );
    expect((await readJob(ON_B.id)).status).toBe('in_progress');
    // The other member is unaffected; b counts again once it re-attests.
    await completeJob(admin, ON_A.id);
    expect((await attest(getDb(), TARGET, { members: ['b'] })).ok).toBe(true);
    await completeJob(admin, ON_B.id);
    expect((await receipts()).length).toBe(2);
  });

  it('refuses receipts for another guard set or an older generation', async () => {
    await enroll(R1, 3);
    const admin = await actorFor(USERS.acmeAdmin);
    // b switched to a guard set nobody staged (a publish without a rollout).
    fleet.b.attestation.guards = () => R2;
    const changed = await refusal(completeJob(admin, ON_B.id));
    expect(changed.decision.source === 'sdk' && changed.decision.detail).toMatch(
      /^unconfirmed: b: guard set sha256:[0-9a-f]{64} is not the required sha256:/,
    );
    // a serves an older generation than the floor.
    fleet.a.generation = 2;
    const older = await refusal(completeJob(admin, ON_A.id));
    expect(older.decision.source === 'sdk' && older.decision.detail).toBe(
      'unconfirmed: a: generation 2 is older than the required 3',
    );
    expect(await receipts()).toEqual([]);
  });

  it('refuses before evaluating while staging, blocked or suspended, and keeps others usable', async () => {
    await enroll();
    const db = getDb();
    const admin = await actorFor(USERS.acmeAdmin);
    await stage(db, TARGET, { generation: 4, guards: R2 });
    expect((await refusal(completeJob(admin, ON_B.id))).detail).toBe(FENCE_DETAIL.staging);
    // b still serves R1: activation is refused and the organization stays blocked.
    const refused = await activate(db, TARGET);
    expect(refused.ok).toBe(false);
    expect((await refusal(completeJob(admin, ON_B.id))).detail).toBe(FENCE_DETAIL.blocked);
    await suspend(db, TARGET, 'incident 42');
    expect((await refusal(completeJob(admin, ON_A.id))).detail).toBe(FENCE_DETAIL.suspended);
    expect(fleet.a.calls.length + fleet.b.calls.length).toBe(0);
    await completeJob(await actorFor(USERS.birchSupervisor), JOBS.birchStandard.id);
    expect((await readJob(ON_B.id)).status).toBe('in_progress');
  });

  it('refuses a replayed receipt and old receipts after a rollback at a higher generation', async () => {
    await enroll(R1, 3);
    const admin = await actorFor(USERS.acmeAdmin);
    await completeJob(admin, ON_B.id);
    const [used] = await receipts();
    if (used === undefined) throw new Error('no receipt');
    const check = (tx: Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0]) =>
      readEnforcement(tx, TENANTS.acme.id, ENFORCED_HOOK, 'share').then((state) => {
        if (state === undefined) throw new Error('no state');
        return checkCompletionReceipt(tx, state, {
          tenantExternalId: 'tenant-a',
          member: used.member,
          receipt: { member: used.member, token: used.receipt, requestSha256: requestOf(used) },
          traceId: used.traceId,
          nowMs: Date.now(),
        });
      });
    expect(await getDb().transaction(check)).toEqual({
      ok: false,
      reason: 'the receipt already authorized a completion',
    });
    // Roll back to another set at a higher generation: the old receipt names the old ones.
    await getDb().delete(guardCompletionReceipts);
    await enroll(R2, 5);
    const stale = await getDb().transaction(check);
    expect(stale).toEqual({ ok: false, reason: 'generation 3 is older than the required 5' });
  });

  describe('a completion in flight when the rules change', () => {
    beforeEach(() => {
      useManualDeadlines();
    });
    afterEach(() => {
      useRealDeadlines();
    });

    it('is refused at commit and leaves no completion behind', async () => {
      await enroll(R1, 3);
      const admin = await actorFor(USERS.acmeAdmin);
      const evaluating = latch();
      const released = latch();
      fleet.b.decide = async () => {
        evaluating.open();
        await released.opened;
        return decisions.allowed();
      };
      const completion = completeJob(admin, ON_B.id).then(
        () => undefined,
        (error: unknown) => error,
      );
      await evaluating.opened;
      // The cutover commits while the evaluation (under the old rules) is still running.
      expect((await stage(getDb(), TARGET, { generation: 4, guards: R2 })).ok).toBe(true);
      released.open();
      const error = await completion;
      expect(error).toBeInstanceOf(GuardFenceError);
      if (!(error instanceof GuardFenceError)) return;
      expect(error.detail).toBe(FENCE_DETAIL.changed);
      expect(error.decision.source === 'sdk' && error.decision.detail).toBe(
        'changed: admitted at generation 3, now staging at generation 3',
      );
      const job = await readJob(ON_B.id);
      expect([job.status, job.completedAt, job.completedBy]).toEqual(['in_progress', null, null]);
      expect(await receipts()).toEqual([]);
      const [state] = await getDb()
        .select({ state: guardEnforcement.state })
        .from(guardEnforcement)
        .where(eq(guardEnforcement.tenantId, TENANTS.acme.id));
      expect(state?.state).toBe('staging');
    });
  });
});

/** The request digest the stored receipt names (the host stores the token; this reads it). */
function requestOf(row: { readonly receipt: string }): string {
  const [, body = ''] = row.receipt.split('.');
  const claims: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  const request =
    typeof claims === 'object' && claims !== null && 'request' in claims ? claims.request : '';
  return String(request);
}

/** A one-shot latch: `open()` resolves `opened`. */
function latch(): { readonly opened: Promise<void>; readonly open: () => void } {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { opened: promise, open: () => resolve() };
}

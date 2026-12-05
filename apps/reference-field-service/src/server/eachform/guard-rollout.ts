import 'server-only';
import { checkReadiness, guardSetDigest, newChallenge } from '@eachform/server';
import type { GuardRolloutReport, GuardRolloutReporter } from '@eachform/server';
import { and, asc, eq } from 'drizzle-orm';

import type { Database, Transaction } from '../db/client.ts';
import {
  guardEnforcement,
  guardEnforcementEvents,
  guardReadiness,
  tenants,
  type GuardEnforcement,
  type GuardReadiness,
  type GuardRef,
} from '../db/schema.ts';
import { eachform } from '../eachform.ts';
import { readEnforcement } from './guard-enforcement.ts';
import { committedReport, rolloutReporter, send } from './guard-rollout-report.ts';

/**
 * Operator steps of a guard rollout (ADR-0021), each one transaction that locks the organization's
 * enforcement row `FOR UPDATE` and appends an event. Enforcement never waits for management: the
 * steps talk to the database and, for readiness, to the fleet's runtimes. After a step that
 * changed the state commits (stage, activate or its refusal, suspend), it is reported to the
 * control plane, best-effort (see guard-rollout-report.ts).
 *
 * stage → (runtimes sync the published generation) → attest → activate. A refused activation
 * leaves the organization `blocked` with the reasons; `suspend` is the emergency stop and works
 * with management (and the runtimes) unreachable.
 */

/** Which organization's hook, and who acts. */
export interface RolloutTarget {
  /** The organization's external id (`tenant-a`). */
  readonly tenant: string;
  readonly hook: string;
  /** Recorded on every event. */
  readonly operator: string;
  /** Where committed steps are reported; by default the app's Studio broker settings. */
  readonly reporter?: GuardRolloutReporter | undefined;
}

/** What a step did, for the CLI. */
export interface RolloutReport {
  readonly ok: boolean;
  readonly state: GuardEnforcement['state'] | 'none';
  readonly lines: readonly string[];
}

/** A step's outcome and, when it committed a change, what to report. */
interface Committed extends RolloutReport {
  readonly report?: GuardRolloutReport | undefined;
}

async function committed(
  tx: Transaction,
  tenantId: string,
  target: RolloutTarget,
  result: RolloutReport,
): Promise<Committed> {
  return { ...result, report: await committedReport(tx, tenantId, target) };
}

/** Reports a committed change (after the commit) and says how that went. */
async function reported(target: RolloutTarget, step: Committed): Promise<RolloutReport> {
  const { report, ...result } = step;
  const line = await send(report, target.reporter ?? rolloutReporter());
  return line === undefined ? result : { ...result, lines: [...result.lines, line] };
}

/** Defaults of {@link activate}. */
export const ACTIVATION_DEFAULTS = { maxAgeMs: 120_000, minLeaseMs: 60_000 } as const;
/** How old a readiness answer may be when it is recorded. */
const ATTEST_MAX_AGE_MS = 30_000;

/** The internal id of the organization with external id `externalId`. */
export async function tenantIdOf(tx: Transaction, externalId: string): Promise<string> {
  const [row] = await tx
    .select({ id: tenants.id })
    .from(tenants)
    .where(eq(tenants.externalId, externalId));
  if (row === undefined) throw new Error(`organization ${externalId} not found`);
  return row.id;
}

async function event(
  tx: Transaction,
  row: { readonly tenantId: string; readonly hook: string },
  values: {
    readonly event: string;
    readonly state: string;
    readonly generation?: number | null;
    readonly guardSet?: string | null;
    readonly detail?: string | null;
  },
  operator: string,
): Promise<void> {
  await tx.insert(guardEnforcementEvents).values({
    tenantId: row.tenantId,
    hook: row.hook,
    event: values.event,
    state: values.state,
    generation: values.generation ?? null,
    guardSet: values.guardSet ?? null,
    detail: values.detail ?? null,
    operator,
  });
}

/**
 * Stages a candidate guard set at `generation` (higher than the active floor): the organization
 * becomes `staging` and refuses completions until {@link activate} succeeds. Creates the
 * organization's enforcement row the first time. The fleet is `fleet`, default every configured
 * member; every one of them must attest readiness before activation.
 */
export async function stage(
  db: Database,
  target: RolloutTarget,
  candidate: {
    readonly generation: number;
    readonly guards: readonly GuardRef[];
    readonly fleet?: readonly string[];
  },
): Promise<RolloutReport> {
  const configured = eachform.guardFleetMembers();
  const fleet = [...(candidate.fleet ?? configured)];
  const unknown = fleet.filter((member) => !configured.includes(member));
  if (fleet.length === 0 || unknown.length > 0) {
    throw new Error(
      `the fleet must name configured members (${configured.join(', ') || 'none configured: set EACHFORM_GUARD_FLEET'})`,
    );
  }
  if (!Number.isSafeInteger(candidate.generation) || candidate.generation < 1) {
    throw new Error('the generation must be a positive integer');
  }
  const guardSet = guardSetDigest(candidate.guards);
  const step = await db.transaction(async (tx): Promise<Committed> => {
    const id = await tenantIdOf(tx, target.tenant);
    const existing = await readEnforcement(tx, id, target.hook, 'update');
    if (existing !== undefined && candidate.generation <= existing.generation) {
      return {
        ok: false,
        state: existing.state,
        lines: [
          `refused: generation ${candidate.generation} is not higher than the active floor ${existing.generation}`,
        ],
      };
    }
    const values = {
      state: 'staging' as const,
      candidateGeneration: candidate.generation,
      candidateGuardSet: guardSet,
      candidateGuards: candidate.guards,
      message: null,
      updatedAt: new Date(),
    };
    await (existing === undefined
      ? tx.insert(guardEnforcement).values({ tenantId: id, hook: target.hook, fleet, ...values })
      : tx
          .update(guardEnforcement)
          .set({ ...values, fleet })
          .where(and(eq(guardEnforcement.tenantId, id), eq(guardEnforcement.hook, target.hook))));
    // Readiness for an earlier candidate proves nothing about this one.
    await tx
      .delete(guardReadiness)
      .where(and(eq(guardReadiness.tenantId, id), eq(guardReadiness.hook, target.hook)));
    const detail = `fleet ${fleet.join(',')}; guards ${candidate.guards.map((g) => `${g.feature}=${g.artifact}`).join(', ') || 'none'}`;
    await event(
      tx,
      { tenantId: id, hook: target.hook },
      { event: 'staged', state: 'staging', generation: candidate.generation, guardSet, detail },
      target.operator,
    );
    return committed(tx, id, target, {
      ok: true,
      state: 'staging',
      lines: [`staged generation ${candidate.generation} guard set ${guardSet} (${detail})`],
    });
  });
  return reported(target, step);
}

/** What readiness must prove now: the candidate while one is staged, else the active set. */
function requirement(row: GuardEnforcement): { guardSet: string; generation: number } | undefined {
  if (row.candidateGuardSet !== null && row.candidateGeneration !== null) {
    return { guardSet: row.candidateGuardSet, generation: row.candidateGeneration };
  }
  return row.guardSet === null ? undefined : { guardSet: row.guardSet, generation: row.generation };
}

/**
 * Asks fleet members (default: all) for readiness with a fresh challenge and records each answer
 * that proves the current requirement (see {@link requirement}). A member that restarted must
 * attest again before its receipts count.
 */
export async function attest(
  db: Database,
  target: RolloutTarget,
  options: { readonly members?: readonly string[]; readonly nowMs?: () => number } = {},
): Promise<RolloutReport> {
  const now = options.nowMs ?? Date.now;
  const before = await db.transaction(async (tx) => {
    const id = await tenantIdOf(tx, target.tenant);
    return readEnforcement(tx, id, target.hook);
  });
  if (before === undefined) return { ok: false, state: 'none', lines: ['nothing staged'] };
  const members = options.members ?? before.fleet;
  // The runtime calls happen outside any transaction; each answer is checked under the lock.
  const answers = await Promise.all(
    members.map(async (member) => {
      const challenge = newChallenge();
      const result = await eachform.attestGuardReadiness(member, {
        tenant: target.tenant,
        hook: target.hook,
        challenge,
      });
      return { member, challenge, result };
    }),
  );
  return db.transaction(async (tx) => {
    const row = await readEnforcement(tx, before.tenantId, target.hook, 'update');
    if (row === undefined) return { ok: false, state: 'none', lines: ['nothing staged'] };
    const required = requirement(row);
    if (required === undefined) return { ok: false, state: row.state, lines: ['nothing staged'] };
    const lines: string[] = [];
    let ok = true;
    for (const { member, challenge, result } of answers) {
      let problem: string | undefined;
      if (!row.fleet.includes(member)) problem = 'not in the fleet';
      else if (!result.ok) problem = `no readiness: ${result.detail}`;
      else {
        problem = checkReadiness(result.claims, {
          appId: eachform.appId,
          environment: eachform.environment,
          tenant: target.tenant,
          hook: target.hook,
          guardSet: required.guardSet,
          minGeneration: required.generation,
          challenge,
          nowMs: now(),
          maxAgeMs: ATTEST_MAX_AGE_MS,
          minLeaseMs: 0,
        });
      }
      if (problem !== undefined || !result.ok) {
        ok = false;
        lines.push(`${member}: refused: ${problem ?? 'no readiness'}`);
        // oxlint-disable-next-line no-await-in-loop -- one event per member, in order
        await event(
          tx,
          row,
          { event: 'attest_refused', state: row.state, detail: `${member}: ${problem}` },
          target.operator,
        );
        continue;
      }
      const claims = result.claims;
      const values = {
        instance: String(claims['instance']),
        boot: String(claims['boot']),
        generation: Number(claims['generation']),
        guardSet: String(claims['guardSet']),
        leaseNotAfter: Number(claims['leaseNotAfter']),
        challenge,
        attestation: result.token,
        attestedAt: new Date(),
      };
      // oxlint-disable-next-line no-await-in-loop -- one row per member, in order
      await tx
        .insert(guardReadiness)
        .values({ tenantId: row.tenantId, hook: row.hook, member, ...values })
        .onConflictDoUpdate({
          target: [guardReadiness.tenantId, guardReadiness.hook, guardReadiness.member],
          set: values,
        });
      const detail = `${member}: instance ${values.instance} boot ${values.boot} generation ${values.generation} lease ${values.leaseNotAfter}`;
      // oxlint-disable-next-line no-await-in-loop -- one event per member, in order
      await event(
        tx,
        row,
        {
          event: 'attested',
          state: row.state,
          generation: values.generation,
          guardSet: values.guardSet,
          detail,
        },
        target.operator,
      );
      lines.push(`${detail}: ready`);
    }
    return { ok, state: row.state, lines };
  });
}

function readinessProblem(
  row: GuardEnforcement,
  tenant: string,
  member: string,
  ready: GuardReadiness | undefined,
  options: { readonly nowMs: number; readonly maxAgeMs: number; readonly minLeaseMs: number },
): string | undefined {
  if (ready === undefined) return 'has not attested readiness';
  const claims = eachform.openGuardAttestation(member, ready.attestation);
  if (claims === undefined) return 'its readiness attestation does not verify';
  return checkReadiness(claims, {
    appId: eachform.appId,
    environment: eachform.environment,
    tenant,
    hook: row.hook,
    guardSet: row.candidateGuardSet ?? '',
    minGeneration: row.candidateGeneration ?? Number.MAX_SAFE_INTEGER,
    challenge: ready.challenge,
    ...options,
  });
}

/**
 * Activates the staged candidate if every fleet member's recorded readiness (re-verified now)
 * proves it: the candidate guard set at the candidate generation or later, at most `maxAgeMs`
 * old, with at least `minLeaseMs` of lease left and no kill switch deny. Otherwise the
 * organization is `blocked`, with the reasons in its message.
 */
export async function activate(
  db: Database,
  target: RolloutTarget,
  options: {
    readonly maxAgeMs?: number;
    readonly minLeaseMs?: number;
    readonly nowMs?: number;
  } = {},
): Promise<RolloutReport> {
  const step = await db.transaction(async (tx): Promise<Committed> => {
    const id = await tenantIdOf(tx, target.tenant);
    const row = await readEnforcement(tx, id, target.hook, 'update');
    if (row === undefined) return { ok: false, state: 'none', lines: ['nothing staged'] };
    if (row.candidateGuardSet === null || row.candidateGeneration === null) {
      return { ok: false, state: row.state, lines: [`nothing staged (state ${row.state})`] };
    }
    const tenant = target.tenant;
    const readiness = await tx
      .select()
      .from(guardReadiness)
      .where(and(eq(guardReadiness.tenantId, id), eq(guardReadiness.hook, target.hook)))
      .orderBy(asc(guardReadiness.member));
    const checks = {
      nowMs: options.nowMs ?? Date.now(),
      maxAgeMs: options.maxAgeMs ?? ACTIVATION_DEFAULTS.maxAgeMs,
      minLeaseMs: options.minLeaseMs ?? ACTIVATION_DEFAULTS.minLeaseMs,
    };
    const problems = row.fleet.flatMap((member) => {
      const ready = readiness.find((r) => r.member === member);
      const problem = readinessProblem(row, tenant, member, ready, checks);
      return problem === undefined ? [] : [`${member} ${problem}`];
    });
    if (row.fleet.length === 0) problems.push('the fleet is empty');
    if (problems.length > 0) {
      const message = `activation of generation ${row.candidateGeneration} refused: ${problems.join('; ')}`;
      await tx
        .update(guardEnforcement)
        .set({ state: 'blocked', message, updatedAt: new Date() })
        .where(and(eq(guardEnforcement.tenantId, id), eq(guardEnforcement.hook, target.hook)));
      await event(
        tx,
        row,
        {
          event: 'activation_refused',
          state: 'blocked',
          generation: row.candidateGeneration,
          guardSet: row.candidateGuardSet,
          detail: message,
        },
        target.operator,
      );
      return committed(tx, id, target, { ok: false, state: 'blocked', lines: [message] });
    }
    await tx
      .update(guardEnforcement)
      .set({
        state: 'open',
        generation: row.candidateGeneration,
        guardSet: row.candidateGuardSet,
        guards: row.candidateGuards ?? [],
        candidateGeneration: null,
        candidateGuardSet: null,
        candidateGuards: null,
        message: null,
        updatedAt: new Date(),
      })
      .where(and(eq(guardEnforcement.tenantId, id), eq(guardEnforcement.hook, target.hook)));
    const detail = `fleet ${row.fleet.join(',')} ready for ${tenant}`;
    await event(
      tx,
      row,
      {
        event: 'activated',
        state: 'open',
        generation: row.candidateGeneration,
        guardSet: row.candidateGuardSet,
        detail,
      },
      target.operator,
    );
    return committed(tx, id, target, {
      ok: true,
      state: 'open',
      lines: [
        `activated generation ${row.candidateGeneration} guard set ${row.candidateGuardSet} (${detail})`,
      ],
    });
  });
  return reported(target, step);
}

/**
 * The emergency stop: the organization refuses every guarded completion (blocked, never
 * bypassed) until a candidate is staged and activated. Database only: works with management and
 * the runtimes unreachable. Creates the row (with every configured member) if there is none.
 */
export async function suspend(
  db: Database,
  target: RolloutTarget,
  reason: string,
): Promise<RolloutReport> {
  if (reason.trim() === '') throw new Error('a reason is required');
  const step = await db.transaction(async (tx): Promise<Committed> => {
    const id = await tenantIdOf(tx, target.tenant);
    const existing = await readEnforcement(tx, id, target.hook, 'update');
    const message = `suspended: ${reason}`;
    if (existing === undefined) {
      await tx.insert(guardEnforcement).values({
        tenantId: id,
        hook: target.hook,
        state: 'suspended',
        fleet: [...eachform.guardFleetMembers()],
        message,
      });
    } else {
      await tx
        .update(guardEnforcement)
        .set({ state: 'suspended', message, updatedAt: new Date() })
        .where(and(eq(guardEnforcement.tenantId, id), eq(guardEnforcement.hook, target.hook)));
    }
    await event(
      tx,
      { tenantId: id, hook: target.hook },
      {
        event: 'suspended',
        state: 'suspended',
        generation: existing?.generation ?? 0,
        detail: reason,
      },
      target.operator,
    );
    return committed(tx, id, target, { ok: true, state: 'suspended', lines: [message] });
  });
  return reported(target, step);
}

/** The organization's enforcement row and recorded readiness. */
export async function status(
  db: Database,
  target: Omit<RolloutTarget, 'operator'>,
): Promise<{
  readonly enforcement: GuardEnforcement | undefined;
  readonly readiness: readonly GuardReadiness[];
}> {
  return db.transaction(async (tx) => {
    const id = await tenantIdOf(tx, target.tenant);
    const enforcement = await readEnforcement(tx, id, target.hook);
    const readiness = await tx
      .select()
      .from(guardReadiness)
      .where(and(eq(guardReadiness.tenantId, id), eq(guardReadiness.hook, target.hook)))
      .orderBy(asc(guardReadiness.member));
    return { enforcement, readiness };
  });
}

import 'server-only';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { guardRolloutReporterFromEnv } from '@eachform/server';
import type { GuardRolloutReport, GuardRolloutReporter } from '@eachform/server';
import { and, desc, eq } from 'drizzle-orm';

import type { Database, Transaction } from '../db/client.ts';
import { guardEnforcementEvents } from '../db/schema.ts';
import { eachform } from '../eachform.ts';
import { readEnforcement } from './guard-enforcement.ts';

/**
 * Telling the control plane about each committed rollout step (ADR-0021, E7-d), so the Console
 * and Studio show what the app enforces. Best-effort: the committed row decides enforcement, a
 * failed report never undoes or blocks a step, and it is only a line in the step's output.
 *
 * Each report's id comes from the step's own event row (its identity is the row's version) and
 * what it reports, so sending it again after a restart (`guard-rollout report`) is recorded once.
 * Reporting is on when the app has a Studio broker (`EACHFORM_STUDIO_URL`,
 * `EACHFORM_STUDIO_BROKER_TOKEN`, issued with the `guard-rollouts:report` scope); the app and
 * environment default to the ones the app runs as.
 */

/** Most characters of a report's message. */
const MESSAGE_LIMIT = 1000;

/** The report of the tenant's hook as its latest committed event left it. */
export async function committedReport(
  tx: Transaction,
  tenantId: string,
  target: { readonly tenant: string; readonly hook: string },
): Promise<GuardRolloutReport | undefined> {
  const row = await readEnforcement(tx, tenantId, target.hook, 'share');
  const [latest] = await tx
    .select({ id: guardEnforcementEvents.id })
    .from(guardEnforcementEvents)
    .where(
      and(
        eq(guardEnforcementEvents.tenantId, tenantId),
        eq(guardEnforcementEvents.hook, target.hook),
      ),
    )
    .orderBy(desc(guardEnforcementEvents.id))
    .limit(1);
  if (row === undefined || latest === undefined) return undefined;
  // Staging and blocked are about the candidate; open and suspended about what is enforced.
  const pending = row.state === 'staging' || row.state === 'blocked';
  const generation = pending ? (row.candidateGeneration ?? row.generation) : row.generation;
  const guards = (pending ? (row.candidateGuards ?? []) : row.guards).map((guard) => ({
    feature: guard.feature,
    artifact: guard.artifact,
  }));
  const message =
    row.message === null || row.state === 'open' || row.state === 'staging'
      ? undefined
      : row.message.slice(0, MESSAGE_LIMIT);
  const body = {
    tenant: target.tenant,
    hook: target.hook,
    state: row.state,
    generation,
    guards,
    ...(message === undefined ? {} : { message }),
  };
  const digest = createHash('sha256')
    .update(JSON.stringify([tenantId, body]))
    .digest('hex')
    .slice(0, 32);
  return { ...body, reportId: `rollout:${latest.id}:${digest}` };
}

/**
 * The reporter the app's settings give, or `undefined` when it has no Studio broker. Settings
 * that are present but invalid make a reporter that says so on every report.
 */
export function rolloutReporter(
  env: Readonly<Record<string, string | undefined>> = process.env,
): GuardRolloutReporter | undefined {
  try {
    const caFile = env['EACHFORM_STUDIO_CA_FILE'];
    return guardRolloutReporterFromEnv(
      {
        ...env,
        EACHFORM_APP: env['EACHFORM_APP'] || eachform.appId,
        EACHFORM_ENVIRONMENT: env['EACHFORM_ENVIRONMENT'] || eachform.environment,
      },
      caFile ? { ca: readFileSync(caFile, 'utf8') } : {},
    );
  } catch (error) {
    const detail = `configuration: ${error instanceof Error ? error.message : String(error)}`;
    return async (report) =>
      Promise.resolve({ ok: false, detail, reportId: report.reportId ?? '' });
  }
}

/** Sends `report`; the line for the step's output, or none when reporting is off. */
export async function send(
  report: GuardRolloutReport | undefined,
  reporter: GuardRolloutReporter | undefined,
): Promise<string | undefined> {
  if (report === undefined || reporter === undefined) return undefined;
  const result = await reporter(report);
  if (result.ok) {
    return `reported ${report.state} (generation ${report.generation}) to the Console${result.recorded ? '' : ', already recorded'}`;
  }
  return `not reported to the Console (${result.detail}); the step is committed: send it again with \`guard-rollout report\``;
}

/** Sends the report of the tenant's hook as it stands (after a restart, or to retry). */
export async function resend(
  db: Database,
  tenantId: string,
  target: { readonly tenant: string; readonly hook: string },
  reporter: GuardRolloutReporter | undefined = rolloutReporter(),
): Promise<{ readonly ok: boolean; readonly line: string }> {
  if (reporter === undefined) {
    return {
      ok: false,
      line: 'reporting is off: set EACHFORM_STUDIO_URL and EACHFORM_STUDIO_BROKER_TOKEN',
    };
  }
  const report = await db.transaction(async (tx) => committedReport(tx, tenantId, target));
  if (report === undefined) return { ok: false, line: 'nothing to report' };
  const line = (await send(report, reporter)) ?? 'not reported';
  return { ok: line.startsWith('reported'), line };
}

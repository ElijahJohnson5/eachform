import 'server-only';
import { parseArgs } from 'node:util';

import { getDb } from '../db/client.ts';
import type { GuardRef } from '../db/schema.ts';
import { ENFORCED_HOOK, checkCompletionReceipt, readEnforcement } from './guard-enforcement.ts';
import { resend } from './guard-rollout-report.ts';
import {
  ACTIVATION_DEFAULTS,
  activate,
  attest,
  stage,
  status,
  suspend,
  tenantIdOf,
} from './guard-rollout.ts';
import type { RolloutReport, RolloutTarget } from './guard-rollout.ts';

export const GUARD_ROLLOUT_USAGE = `Usage: guard-rollout <command> --tenant <org external id> [--hook job.beforeComplete] [--operator <name>] ...

Commands (ADR-0021; each locks the organization's enforcement row and records an event):
  stage --generation <n> --guard <feature>=<sha256:artifact> [--guard ...] [--fleet a,b]
      Stage the exact candidate published at generation n (higher than the active floor).
      Completions are refused until activate succeeds. --fleet defaults to EACHFORM_GUARD_FLEET.
  attest [--member <name>]
      Ask fleet members (default: all) for readiness and record each answer that proves the
      staged candidate (or, with none staged, the active guard set). Run it again for a member
      that restarted.
  activate [--max-age-s ${ACTIVATION_DEFAULTS.maxAgeMs / 1000}] [--min-lease-s ${ACTIVATION_DEFAULTS.minLeaseMs / 1000}]
      Reopen completions if every fleet member's readiness proves the candidate; otherwise the
      organization stays blocked, with the reasons.
  suspend --reason <text>
      Emergency stop: refuse every completion until a candidate is staged and activated.
      Database only (works with management and the runtimes down).
  status
      Print the enforcement state and recorded readiness as JSON.
  report
      Send the Console the state the latest step left (each step that changes the state sends
      it on its own; this re-sends after a restart or a failed report, recorded once).
  check-receipt --member <name> --receipt <token> --request <sha256 hex> --trace <trace id>
      Check whether a receipt could authorize a completion now (it never completes anything).

Exit status: 0 on success, 1 if the step was refused, 2 on usage errors.`;

interface Output {
  log(line: string): void;
  error(line: string): void;
}

function guards(values: readonly string[]): GuardRef[] {
  return values.map((value) => {
    const at = value.indexOf('=');
    const feature = value.slice(0, at);
    const artifact = value.slice(at + 1);
    if (at < 1 || !/^sha256:[0-9a-f]{64}$/.test(artifact)) {
      throw new Error(`--guard ${value}: expected <feature>=sha256:<64 hex>`);
    }
    return { feature, artifact };
  });
}

function seconds(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a number of seconds`);
  return n * 1000;
}

function print(out: Output, report: RolloutReport): number {
  for (const line of report.lines) out.log(line);
  out.log(`state: ${report.state}`);
  return report.ok ? 0 : 1;
}

/** Runs the `guard-rollout` command. Returns the process exit status. */
export async function runGuardRollout(argv: readonly string[], out: Output): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        tenant: { type: 'string' },
        hook: { type: 'string', default: ENFORCED_HOOK },
        operator: { type: 'string' },
        generation: { type: 'string' },
        guard: { type: 'string', multiple: true, default: [] },
        fleet: { type: 'string' },
        member: { type: 'string' },
        'max-age-s': { type: 'string' },
        'min-lease-s': { type: 'string' },
        reason: { type: 'string' },
        receipt: { type: 'string' },
        request: { type: 'string' },
        trace: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    out.error(
      `${error instanceof Error ? error.message : String(error)}\n\n${GUARD_ROLLOUT_USAGE}`,
    );
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.help === true) {
    out.log(GUARD_ROLLOUT_USAGE);
    return 0;
  }
  if (command === undefined || rest.length > 0 || values.tenant === undefined) {
    out.error(`a command and --tenant are required\n\n${GUARD_ROLLOUT_USAGE}`);
    return 2;
  }
  const target: RolloutTarget = {
    tenant: values.tenant,
    hook: values.hook,
    operator: values.operator ?? process.env['USER'] ?? 'cli',
  };
  const db = getDb();
  try {
    switch (command) {
      case 'stage': {
        const generation = Number(values.generation);
        const fleet = values.fleet?.split(',').map((m) => m.trim());
        return print(
          out,
          await stage(db, target, {
            generation,
            guards: guards(values.guard),
            ...(fleet === undefined ? {} : { fleet }),
          }),
        );
      }
      case 'attest':
        return print(
          out,
          await attest(db, target, values.member === undefined ? {} : { members: [values.member] }),
        );
      case 'activate': {
        const maxAgeMs = seconds(values['max-age-s'], 'max-age-s');
        const minLeaseMs = seconds(values['min-lease-s'], 'min-lease-s');
        return print(
          out,
          await activate(db, target, {
            ...(maxAgeMs === undefined ? {} : { maxAgeMs }),
            ...(minLeaseMs === undefined ? {} : { minLeaseMs }),
          }),
        );
      }
      case 'suspend':
        return print(out, await suspend(db, target, values.reason ?? ''));
      case 'status':
        out.log(JSON.stringify(await status(db, target), null, 2));
        return 0;
      case 'report': {
        const id = await db.transaction(async (tx) => tenantIdOf(tx, target.tenant));
        const sent = await resend(db, id, target);
        out.log(sent.line);
        return sent.ok ? 0 : 1;
      }
      case 'check-receipt':
        return await checkReceiptCommand(out, target, values);
      default:
        out.error(`unknown command ${command}\n\n${GUARD_ROLLOUT_USAGE}`);
        return 2;
    }
  } catch (error) {
    out.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

async function checkReceiptCommand(
  out: Output,
  target: RolloutTarget,
  values: {
    readonly member?: string | undefined;
    readonly receipt?: string | undefined;
    readonly request?: string | undefined;
    readonly trace?: string | undefined;
  },
): Promise<number> {
  const { member, receipt, request, trace } = values;
  if (!member || !receipt || !request || !trace) {
    throw new Error('check-receipt needs --member, --receipt, --request and --trace');
  }
  const verdict = await getDb().transaction(async (tx) => {
    const id = await tenantIdOf(tx, target.tenant);
    const locked = await readEnforcement(tx, id, target.hook, 'share');
    if (locked === undefined) return { ok: false as const, reason: 'nothing staged' };
    return checkCompletionReceipt(tx, locked, {
      tenantExternalId: target.tenant,
      member,
      receipt: { member, token: receipt, requestSha256: request },
      traceId: trace,
      nowMs: Date.now(),
    });
  });
  out.log(verdict.ok ? 'accepted' : `refused: ${verdict.reason}`);
  return verdict.ok ? 0 : 1;
}

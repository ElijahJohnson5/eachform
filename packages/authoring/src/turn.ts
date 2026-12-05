/**
 * One admitted turn (ADR-0023): ask the adapter, parse its output strictly, check any plan, and
 * repair a bounded number of times by feeding the problems back. The result is exactly one
 * outcome; an invalid or unavailable answer never replaces the last valid draft.
 */

import { AdapterUnavailableError } from './adapter.ts';
import type { AuthoringAdapter, ConversationLine, RepairAttempt } from './adapter.ts';
import type { Brief } from './brief.ts';
import type { PlanOpBatch } from './ops/types.ts';
import type { PlanDiagnostic } from './plan/check.ts';
import { parseAuthoringResult } from './result.ts';
import type { ResultOption } from './result.ts';

/** Attempts after the first one, at most (each fed the previous attempt's problems). */
export const MAX_REPAIRS = 2;

/** A plan that passed every check, ready to save and render. */
export interface CheckedDraft {
  readonly plan: Readonly<Record<string, unknown>>;
  readonly planDigest: string;
  readonly manifestDigest: string;
  readonly warnings: readonly PlanDiagnostic[];
}

export type Evaluation =
  | { readonly ok: true; readonly draft: CheckedDraft }
  | { readonly ok: false; readonly diagnostics: readonly PlanDiagnostic[] };

export type TurnOutcome =
  | {
      readonly kind: 'clarification';
      readonly question: string;
      readonly about: 'role' | 'value' | 'other';
      readonly options: readonly ResultOption[];
    }
  | {
      readonly kind: 'draft';
      readonly summary: string;
      readonly notes: readonly string[];
      readonly draft: CheckedDraft;
      readonly attempts: number;
      /** The operation batches that made the draft from the turn's start (ADR-0029). */
      readonly batches?: readonly PlanOpBatch[];
      /** Their changelog lines, in the administrator's words. */
      readonly changes?: readonly string[];
      /** Tool calls the turn made (a tool turn). */
      readonly toolCalls?: number;
    }
  | {
      readonly kind: 'unsupported';
      readonly explanation: string;
      readonly requested: readonly string[];
      readonly alternatives: readonly ResultOption[];
    }
  | {
      readonly kind: 'invalid';
      readonly reason: 'output' | 'plan' | 'unavailable' | 'limit';
      readonly explanation: string;
      readonly problems: readonly string[];
      readonly diagnostics: readonly PlanDiagnostic[];
      readonly attempts: number;
    };

export interface TurnInputs {
  readonly adapter: AuthoringAdapter;
  readonly system: string;
  readonly brief: Brief;
  readonly conversation: readonly ConversationLine[];
  readonly message: string;
  /** Roles the catalog declares: a question about a role may offer only these. */
  readonly declaredRoles: ReadonlySet<string>;
  /** Normalizes, checks and lowers a proposed plan. */
  readonly evaluate: (plan: Readonly<Record<string, unknown>>) => Evaluation;
  readonly signal: AbortSignal;
  readonly maxRepairs?: number;
}

const MAX_OUTPUT_ECHO = 32 * 1024;

function serialized(value: unknown): string {
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  return text.length > MAX_OUTPUT_ECHO ? text.slice(0, MAX_OUTPUT_ECHO) : text;
}

/** A checker diagnostic as one line for a repair attempt. */
export function diagnosticLine(diagnostic: PlanDiagnostic): string {
  return `${diagnostic.code} at ${diagnostic.pointer || '/'}: ${diagnostic.message}. Instead: ${diagnostic.alternative}`;
}

export const NOTHING_CHANGED = 'Nothing was changed: your last valid preview is kept.';

/**
 * Why an adapter gave no answer, safely: an adapter's own error carries a safe description (kind
 * and HTTP status, never the provider's body or the key); anything else is named by its class.
 */
export function unavailableReason(error: unknown): string {
  return error instanceof AdapterUnavailableError
    ? error.message.slice(0, 120)
    : error instanceof Error && error.name !== 'Error'
      ? error.name
      : 'no answer';
}

/** Runs one turn. Never throws for adapter or model problems: they become an `invalid` outcome. */
export async function runTurn(inputs: TurnInputs): Promise<TurnOutcome> {
  const maxRepairs = inputs.maxRepairs ?? MAX_REPAIRS;
  const repairs: RepairAttempt[] = [];
  let lastDiagnostics: readonly PlanDiagnostic[] = [];
  for (let attempt = 0; attempt <= maxRepairs; attempt += 1) {
    let raw: unknown;
    try {
      // oxlint-disable-next-line no-await-in-loop -- each repair needs the previous attempt's problems
      raw = await inputs.adapter.propose(
        {
          system: inputs.system,
          brief: inputs.brief,
          conversation: inputs.conversation,
          message: inputs.message,
          repairs,
        },
        inputs.signal,
      );
    } catch (error) {
      const reason = unavailableReason(error);
      return {
        kind: 'invalid',
        reason: 'unavailable',
        explanation: `Studio's authoring model did not answer (${reason}). ${NOTHING_CHANGED}`,
        problems: [],
        diagnostics: [],
        attempts: attempt + 1,
      };
    }
    const parsed = parseAuthoringResult(raw);
    if (!parsed.ok) {
      repairs.push({ output: serialized(raw), reason: 'output', problems: parsed.problems });
      continue;
    }
    const { result } = parsed;
    if (result.kind === 'clarify') {
      const unknown =
        result.about === 'role'
          ? result.options.filter((option) => !inputs.declaredRoles.has(option.value))
          : [];
      if (unknown.length > 0) {
        repairs.push({
          output: serialized(raw),
          reason: 'output',
          problems: unknown.map(
            (option) =>
              `option ${option.value} is not a declared role; offer only ${[...inputs.declaredRoles].toSorted().join(', ')}`,
          ),
        });
        continue;
      }
      return {
        kind: 'clarification',
        question: result.question,
        about: result.about,
        options: result.options,
      };
    }
    if (result.kind === 'unsupported') {
      return {
        kind: 'unsupported',
        explanation: result.explanation,
        requested: result.requested,
        alternatives: result.alternatives,
      };
    }
    const evaluation = inputs.evaluate(result.plan);
    if (evaluation.ok) {
      return {
        kind: 'draft',
        summary: result.summary,
        notes: result.notes,
        draft: evaluation.draft,
        attempts: attempt + 1,
      };
    }
    lastDiagnostics = evaluation.diagnostics;
    repairs.push({
      output: serialized(raw),
      reason: 'plan',
      problems: evaluation.diagnostics
        .filter((diagnostic) => diagnostic.severity === 'error')
        .map(diagnosticLine),
    });
  }

  const attempts = maxRepairs + 1;
  const last = repairs.at(-1);
  if (last?.reason === 'plan') {
    const first = lastDiagnostics.find((diagnostic) => diagnostic.severity === 'error');
    return {
      kind: 'invalid',
      reason: 'plan',
      explanation: `Studio's proposal did not pass the plan checks after ${attempts} attempts${first ? ` (${first.message})` : ''}. ${NOTHING_CHANGED} Try asking for the change differently.`,
      problems: last.problems,
      diagnostics: lastDiagnostics,
      attempts,
    };
  }
  return {
    kind: 'invalid',
    reason: 'output',
    explanation: `Studio's answer was not in a form it can use after ${attempts} attempts (${last?.problems[0] ?? 'unreadable'}). ${NOTHING_CHANGED} Try asking for the change differently.`,
    problems: last?.problems ?? [],
    diagnostics: [],
    attempts,
  };
}

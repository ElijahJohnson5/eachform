/**
 * One admitted turn as a bounded tool loop (experience plan §8.3, ADR-0029). The model reads the
 * catalog and the draft, applies small operation batches (each checked as a unit and reported
 * back, so repairs happen inside the turn) and ends with `finish`, `ask` or `unsupported`. Each
 * applied batch is reported to the caller at once (`onApplied`), which streams it as provisional;
 * nothing is saved here. The turn's result is exactly one outcome, as on the single-shot path
 * (`turn.ts`): an invalid or unavailable turn never replaces the last saved draft, and batches of a
 * turn that ends with a question or as unsupported are discarded.
 *
 * Limits: {@link MAX_TOOL_CALLS} tool calls per turn (a step that calls no tool counts as one),
 * plus the adapter's own token limits and the relay's turn deadline.
 */

import type { FeaturePlan } from '@eachform/protocol';

import type {
  AuthoringAdapter,
  ConversationLine,
  ToolCall,
  ToolExchange,
  ToolResult,
} from './adapter.ts';
import type { Brief } from './brief.ts';
import type { PlanDiagnostic } from './plan/check.ts';
import { toolDefinitions } from './tool-defs.ts';
import { NUDGE } from './tool-prompt.ts';
import { runCall } from './tool-run.ts';
import type { Ending, RunContext, RunState } from './tool-run.ts';
import { NOTHING_CHANGED, unavailableReason } from './turn.ts';
import type { Evaluation, TurnOutcome } from './turn.ts';

/** Tool calls one turn may make. */
export const MAX_TOOL_CALLS = 12;

/** A batch the loop applied: its changelog lines and the provisional draft after it. */
export interface AppliedBatch {
  readonly lines: readonly string[];
  readonly plan: FeaturePlan;
}

export interface ToolLoopInputs {
  readonly adapter: AuthoringAdapter;
  readonly system: string;
  readonly brief: Brief;
  readonly conversation: readonly ConversationLine[];
  readonly message: string;
  readonly context: RunContext;
  /** The draft the turn starts from (a blank plan for a new feature). */
  readonly start: FeaturePlan;
  /** The published revision (storage changes must keep its records), or `null`. */
  readonly published: FeaturePlan | null;
  /** Pins, checks and lowers the final draft. */
  readonly evaluate: (plan: FeaturePlan) => Evaluation;
  readonly signal: AbortSignal;
  readonly maxCalls?: number;
  readonly onApplied?: (batch: AppliedBatch) => void;
  /** What the model is doing, in a few words (`Reading the draft…`). */
  readonly onStatus?: (text: string) => void;
}

const STATUS: Readonly<Record<string, string>> = {
  catalog_search: 'Looking at what the app offers…',
  catalog_describe: 'Reading the details…',
  plan_read: 'Reading the draft…',
  plan_apply: 'Changing the draft…',
};

function ended(
  ending: Ending,
  state: RunState,
  calls: number,
  evaluate: ToolLoopInputs['evaluate'],
): TurnOutcome {
  switch (ending.kind) {
    case 'ask':
      return {
        kind: 'clarification',
        question: ending.question,
        about: ending.about,
        options: ending.options,
      };
    case 'unsupported':
      return {
        kind: 'unsupported',
        explanation: ending.explanation,
        requested: ending.requested,
        alternatives: ending.alternatives,
      };
    default: {
      // Every batch was checked when it applied; this pins, lowers and re-checks the result.
      const evaluation = evaluate(state.plan);
      if (!evaluation.ok) {
        return {
          kind: 'invalid',
          reason: 'plan',
          // Name what failed: an error, not a warning that happens to come first.
          explanation: `Studio's draft did not pass the final checks (${(evaluation.diagnostics.find((d) => d.severity === 'error') ?? evaluation.diagnostics[0])?.message ?? 'unknown problem'}). ${NOTHING_CHANGED}`,
          problems: [],
          diagnostics: evaluation.diagnostics,
          attempts: calls,
        };
      }
      return {
        kind: 'draft',
        summary: ending.summary,
        notes: ending.notes,
        draft: evaluation.draft,
        attempts: 1,
        batches: [...state.batches],
        changes: [...state.lines],
        toolCalls: calls,
      };
    }
  }
}

/** Runs one tool turn. Never throws for adapter or model problems. */
export async function runToolLoop(inputs: ToolLoopInputs): Promise<TurnOutcome> {
  const { adapter } = inputs;
  const step = adapter.step;
  const maxCalls = inputs.maxCalls ?? MAX_TOOL_CALLS;
  const state: RunState = {
    plan: inputs.start,
    published: inputs.published,
    batches: [],
    lines: [],
  };
  const exchanges: ToolExchange[] = [];
  const tools = toolDefinitions();
  let calls = 0;
  /** The problems of the last refused batch, until a later batch applies. */
  let refused: readonly PlanDiagnostic[] = [];
  const unavailable = (reason: string): TurnOutcome => ({
    kind: 'invalid',
    reason: 'unavailable',
    explanation: `Studio's authoring model did not answer (${reason}). ${NOTHING_CHANGED}`,
    problems: [],
    diagnostics: [],
    attempts: Math.max(calls, 1),
  });
  if (!step) return unavailable('it cannot use tools');

  while (calls < maxCalls) {
    let next;
    try {
      // oxlint-disable-next-line no-await-in-loop -- each step needs the previous step's results
      next = await step(
        {
          system: inputs.system,
          brief: inputs.brief,
          conversation: inputs.conversation,
          message: inputs.message,
          tools,
          exchanges,
        },
        inputs.signal,
      );
    } catch (error) {
      return unavailable(unavailableReason(error));
    }
    if (next.calls.length === 0) {
      calls += 1;
      exchanges.push({ step: next, results: [], nudge: NUDGE });
      continue;
    }
    const results: ToolResult[] = [];
    for (const call of next.calls) {
      calls += 1;
      if (calls > maxCalls) {
        results.push({
          id: call.id,
          content: 'Not run: the turn used all its tool calls.',
          isError: true,
        });
        continue;
      }
      const status = STATUS[call.name];
      if (status) inputs.onStatus?.(status);
      const outcome = runCall(safeCall(call), state, inputs.context);
      if (outcome.kind === 'end') return ended(outcome.ending, state, calls, inputs.evaluate);
      if (outcome.applied) {
        refused = [];
        inputs.onApplied?.({ lines: outcome.applied, plan: state.plan });
      }
      if (outcome.kind === 'result' && outcome.refused) refused = outcome.refused;
      results.push({ id: call.id, content: outcome.content, isError: outcome.isError });
    }
    exchanges.push({ step: next, results });
  }
  // A change that kept failing the checks says why, so the administrator can rephrase it.
  return {
    kind: 'invalid',
    reason: 'limit',
    explanation:
      refused.length > 0
        ? `Studio's change kept failing the checks, and it ran out of the ${maxCalls} steps a request may take. ${NOTHING_CHANGED} What was wrong is listed below.`
        : `Studio needed more than the ${maxCalls} steps a request may take. ${NOTHING_CHANGED} Try asking for a smaller change, or one part at a time.`,
    problems: [],
    diagnostics: refused,
    attempts: calls,
  };
}

/** A call with a bounded, string name (adapters pass the model's values through). */
function safeCall(call: ToolCall): ToolCall {
  return {
    id: call.id,
    name: typeof call.name === 'string' ? call.name.slice(0, 64) : '',
    input: call.input,
  };
}

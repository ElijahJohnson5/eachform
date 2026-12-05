/**
 * Eval authors. The scripted author answers from `evals/scripted.json` (what CI runs). The
 * adapter author wraps a real `AuthoringAdapter` through today's single-shot turn (`runTurn`
 * with the generic system prompt, ADR-0023): a draft becomes one `replacePlan` batch, so the
 * same cases measure the current engine now and the E3-b tool loop (one batch per tool call)
 * later.
 */

import { digestJson } from '@eachform/protocol';
import type { CapabilityCatalog } from '@eachform/protocol';

import type { AdapterUsage, AuthoringAdapter } from '../adapter.ts';
import { buildBrief } from '../brief.ts';
import { checkPlan } from '../plan/check.ts';
import { SYSTEM_PROMPT } from '../prompt.ts';
import { runTurn } from '../turn.ts';
import type { Evaluation } from '../turn.ts';
import type { EvalAnswer, EvalAuthor, EvalRequest } from './types.ts';

/** Answers each case from `answers` (case id → answer); a missing answer is invalid. */
export function scriptedAuthor(answers: ReadonlyMap<string, EvalAnswer>): EvalAuthor {
  return {
    name: 'scripted',
    answer: (request) =>
      Promise.resolve(
        answers.get(request.caseId) ?? { outcome: 'invalid', reason: 'no scripted answer' },
      ),
  };
}

/** Checks a proposed plan the way the engine does (pins and feature id kept). */
function evaluator(request: EvalRequest): (plan: Readonly<Record<string, unknown>>) => Evaluation {
  return (proposed) => {
    const plan = { ...proposed, pins: request.plan.pins };
    const check = checkPlan({ plan, catalog: request.catalog, contract: request.contract });
    if (!check.ok || !check.plan || check.plan.feature.id !== request.plan.feature.id) {
      return { ok: false, diagnostics: check.diagnostics };
    }
    return {
      ok: true,
      draft: { plan, planDigest: digestJson(plan), manifestDigest: '', warnings: [] },
    };
  };
}

/**
 * A real adapter as an eval author (manual or nightly, never in the gate). `create` builds the
 * adapter with a usage callback, so each answer reports the tokens its calls used.
 */
export function adapterAuthor(
  create: (onUsage: (usage: AdapterUsage) => void) => AuthoringAdapter,
): EvalAuthor {
  let calls: AdapterUsage[] = [];
  const adapter = create((usage) => calls.push(usage));
  return {
    name: adapter.name,
    answer: async (request, signal) => {
      calls = [];
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reference catalog passes the checker
      const catalog = request.catalog as CapabilityCatalog;
      const brief = buildBrief({
        catalog,
        catalogDigest: request.plan.pins.catalog,
        contractDigest: request.plan.pins.contract,
        base: {
          kind: 'draft',
          feature: request.plan.feature.id,
          conversation: 'eval',
          version: 1,
          planDigest: digestJson(request.plan),
          plan: request.plan,
        },
        fixtures: undefined,
      });
      const outcome = await runTurn({
        adapter,
        system: SYSTEM_PROMPT,
        brief,
        conversation: request.conversation,
        message: request.message,
        declaredRoles: new Set(Object.keys(catalog.roles ?? {})),
        evaluate: evaluator(request),
        signal,
      });
      const usage = {
        inputTokens: calls.reduce((sum, call) => sum + call.inputTokens, 0),
        outputTokens: calls.reduce((sum, call) => sum + call.outputTokens, 0),
        cacheReadTokens: calls.reduce((sum, call) => sum + call.cacheReadTokens, 0),
      };
      const toolCalls = Math.max(calls.length, 1);
      switch (outcome.kind) {
        case 'draft':
          return {
            outcome: 'applied',
            batches: [{ opsVersion: 1, ops: [{ op: 'replacePlan', plan: outcome.draft.plan }] }],
            toolCalls,
            usage,
          };
        case 'clarification':
          return {
            outcome: 'clarify',
            about: outcome.about,
            options: outcome.options,
            toolCalls,
            usage,
          };
        case 'unsupported':
          return { outcome: 'unsupported', toolCalls, usage };
        case 'invalid':
          return { outcome: 'invalid', reason: outcome.explanation, toolCalls, usage };
        default:
          return unreachable(outcome);
      }
    },
  };
}

function unreachable(outcome: never): never {
  throw new TypeError(`unknown turn outcome ${JSON.stringify(outcome)}`);
}

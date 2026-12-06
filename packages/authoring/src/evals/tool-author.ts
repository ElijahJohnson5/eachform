/**
 * The eval author through the tool loop (experience plan §8.3, E3-b): each case is one turn of
 * `runToolLoop` on the case's draft, with the engine's tools, checks and limit of 12 calls, and
 * the batches the loop applied become the answer. With a real adapter it measures the model; with
 * {@link scriptedToolAdapter} (CI) it replays the scripted answers as tool calls, so every
 * scripted batch also passes the loop's own checks, one `plan_apply` per batch.
 */

import { digestJson } from '@eachform/protocol';
import type { CapabilityCatalog } from '@eachform/protocol';

import type { AdapterUsage, AuthoringAdapter } from '../adapter.ts';
import { createScriptedAdapter, parseScript } from '../scripted-adapter.ts';
import type { ScriptCall } from '../scripted-adapter.ts';
import { catalogTools } from '../tool-catalog.ts';
import { runToolLoop } from '../tool-loop.ts';
import { buildToolBrief, TOOL_SYSTEM_PROMPT } from '../tool-prompt.ts';
import type { EvalAnswer, EvalAuthor, EvalRequest } from './types.ts';

/** The scripted answer of a case as a tool turn: its batches, then how it ends. */
function toolCallsOf(answer: EvalAnswer): ScriptCall[] {
  switch (answer.outcome) {
    case 'applied':
      return [
        ...answer.batches.map((batch) => ({
          name: 'plan_apply',
          input: { ops: Object(batch)['ops'], reason: 'scripted' },
        })),
        { name: 'finish', input: { summary: 'Done.', notes: [] } },
      ];
    case 'clarify':
      return [
        {
          name: 'ask',
          input: {
            question: 'Which one do you mean?',
            about: answer.about,
            options: answer.options,
          },
        },
      ];
    case 'unsupported':
      return [
        {
          name: 'unsupported',
          input: { explanation: 'Studio cannot do that here.', missing: [], alternatives: [] },
        },
      ];
    default:
      return [];
  }
}

/** A scripted adapter answering every case with its scripted answer, as tool calls. */
export function scriptedToolAdapter(
  answers: ReadonlyMap<string, EvalAnswer>,
  caseId: string,
): AuthoringAdapter {
  const answer = answers.get(caseId);
  const tools = answer ? toolCallsOf(answer) : [];
  return createScriptedAdapter(
    parseScript({
      script: 1,
      steps:
        tools.length === 0
          ? [{ when: { includes: [] }, reply: { raw: 'no scripted answer' } }]
          : [{ when: { includes: [] }, tools }],
    }),
  );
}

/** An eval author that runs each case through the tool loop with `adapterFor(caseId)`. */
export function toolLoopAuthor(
  name: string,
  adapterFor: (caseId: string, onUsage: (usage: AdapterUsage) => void) => AuthoringAdapter,
): EvalAuthor {
  return {
    name: `${name} (tool loop)`,
    answer: async (request: EvalRequest, signal) => {
      const calls: AdapterUsage[] = [];
      const adapter = adapterFor(request.caseId, (usage) => calls.push(usage));
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reference catalog passes the checker
      const catalog = request.catalog as CapabilityCatalog;
      const pins = request.plan.pins;
      const outcome = await runToolLoop({
        adapter,
        system: TOOL_SYSTEM_PROMPT,
        brief: buildToolBrief({
          catalog,
          pins,
          draft: {
            kind: request.published === null ? 'new feature' : 'previous draft',
            plan: request.plan,
          },
          published: request.published,
          fixtures: undefined,
          ...(request.place === undefined ? {} : { place: request.place }),
        }),
        conversation: request.conversation,
        message: request.message,
        context: {
          catalog,
          contract: request.contract,
          tools: catalogTools(catalog),
          declaredRoles: new Set(Object.keys(catalog.roles ?? {})),
        },
        start: request.plan,
        published: request.published,
        // The runner re-applies and checks the batches; here only the loop's own checks count.
        evaluate: (plan) => ({
          ok: true,
          draft: {
            plan: { ...plan },
            planDigest: digestJson(plan),
            manifestDigest: '',
            warnings: [],
          },
        }),
        signal,
      });
      const usage = {
        inputTokens: calls.reduce((sum, call) => sum + call.inputTokens, 0),
        outputTokens: calls.reduce((sum, call) => sum + call.outputTokens, 0),
        cacheReadTokens: calls.reduce((sum, call) => sum + call.cacheReadTokens, 0),
      };
      switch (outcome.kind) {
        case 'draft':
          return {
            outcome: 'applied',
            batches: outcome.batches ?? [],
            toolCalls: outcome.toolCalls ?? 1,
            usage,
          };
        case 'clarification':
          return { outcome: 'clarify', about: outcome.about, options: outcome.options, usage };
        case 'unsupported':
          return { outcome: 'unsupported', usage };
        default:
          return {
            outcome: 'invalid',
            reason: outcome.explanation,
            toolCalls: outcome.attempts,
            usage,
          };
      }
    },
  };
}

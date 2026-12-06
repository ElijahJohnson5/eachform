/**
 * The eval runner: asks an author each case (without its assertions), applies the operation
 * batches it answers with exactly as Studio would (`parsePlanOps`, then `applyOps` against the
 * published revision), and checks the outcome and the held-out assertions. It records success,
 * tool calls, whole-plan replacements, latency and token usage per case and in total.
 */

import type { FeaturePlan } from '@eachform/protocol';

import { applyOps, opProblemLine } from '../ops/apply.ts';
import { parsePlanOps } from '../ops/parse.ts';
import { failedAssertion } from './assert.ts';
import { baseOf, catalog, contract } from './cases.ts';
import { EVAL_CATEGORIES } from './types.ts';
import type {
  EvalAnswer,
  EvalAuthor,
  EvalCase,
  EvalCaseResult,
  EvalCategory,
  EvalReport,
  EvalUsage,
} from './types.ts';

/** The draft a case's author sees: its base with the case's setup operations applied. */
export function startOf(evalCase: EvalCase): {
  readonly plan: FeaturePlan;
  readonly published: FeaturePlan | null;
} {
  const base = baseOf(evalCase.base);
  if (!evalCase.setup) return base;
  const parsed = parsePlanOps({ opsVersion: 1, ops: evalCase.setup });
  if (!parsed.ok) {
    throw new TypeError(
      `${evalCase.id}: setup does not parse: ${parsed.problems.map((p) => p.message).join('; ')}`,
    );
  }
  const result = applyOps(base.plan, parsed.batch.ops, {
    catalog,
    contract,
    published: base.published,
  });
  if (!result.ok) {
    throw new TypeError(
      `${evalCase.id}: setup does not apply: ${result.problems.map((p) => opProblemLine(p)).join('; ')}`,
    );
  }
  return { plan: result.plan, published: base.published };
}

interface Applied {
  readonly plan: FeaturePlan;
  readonly failures: readonly string[];
  readonly replacedPlan: boolean;
}

/** Applies an answer's batches in order; the first refused batch stops (Studio keeps the draft). */
function applyBatches(
  start: FeaturePlan,
  published: FeaturePlan | null,
  batches: readonly unknown[],
): Applied {
  let plan = start;
  let replacedPlan = false;
  for (const [index, batch] of batches.entries()) {
    const parsed = parsePlanOps(batch);
    if (!parsed.ok) {
      return {
        plan,
        replacedPlan,
        failures: parsed.problems.map((p) => `batch ${index}: ${opProblemLine(p)}`),
      };
    }
    replacedPlan ||= parsed.batch.ops.some((op) => op.op === 'replacePlan');
    const result = applyOps(plan, parsed.batch.ops, { catalog, contract, published });
    if (!result.ok) {
      const lines = result.problems
        .filter((problem) => problem.severity === 'error')
        .map((problem) => `batch ${index}: ${opProblemLine(problem, parsed.batch.ops)}`);
      return { plan, replacedPlan, failures: lines };
    }
    plan = result.plan;
  }
  return { plan, replacedPlan, failures: [] };
}

function outcomeFailures(evalCase: EvalCase, answer: EvalAnswer): string[] {
  if (answer.outcome === 'invalid') return [`the author gave no valid answer: ${answer.reason}`];
  if (answer.outcome !== evalCase.expect.outcome) {
    return [`expected ${evalCase.expect.outcome}, the author answered ${answer.outcome}`];
  }
  if (
    answer.outcome === 'clarify' &&
    evalCase.expect.about &&
    answer.about !== evalCase.expect.about
  ) {
    return [`expected a question about ${evalCase.expect.about}, not ${answer.about}`];
  }
  return [];
}

/** Runs one case. Never throws for author problems: they fail the case. */
export async function runCase(
  evalCase: EvalCase,
  author: EvalAuthor,
  signal: AbortSignal,
): Promise<EvalCaseResult> {
  const start = startOf(evalCase);
  const begun = performance.now();
  let answer: EvalAnswer;
  try {
    answer = await author.answer(
      {
        caseId: evalCase.id,
        message: evalCase.request,
        ...(evalCase.place === undefined ? {} : { place: evalCase.place }),
        conversation: evalCase.conversation ?? [],
        plan: start.plan,
        published: start.published,
        catalog,
        contract,
      },
      signal,
    );
  } catch (error) {
    answer = { outcome: 'invalid', reason: error instanceof Error ? error.name : 'no answer' };
  }
  const milliseconds = performance.now() - begun;
  const applied =
    answer.outcome === 'applied'
      ? applyBatches(start.plan, start.published, answer.batches)
      : { plan: start.plan, failures: [], replacedPlan: false };
  const failures = [...outcomeFailures(evalCase, answer), ...applied.failures];
  if (failures.length === 0) {
    for (const assertion of evalCase.expect.assert) {
      const failed = failedAssertion(assertion, { before: start.plan, after: applied.plan });
      if (failed !== undefined) failures.push(`${assertion.kind}: ${failed}`);
    }
  }
  const toolCalls = answer.toolCalls ?? (answer.outcome === 'applied' ? answer.batches.length : 0);
  return {
    id: evalCase.id,
    category: evalCase.category,
    passed: failures.length === 0,
    outcome: answer.outcome,
    failures,
    toolCalls,
    replacedPlan: applied.replacedPlan,
    milliseconds,
    ...(answer.usage ? { usage: answer.usage } : {}),
  };
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] ?? 0;
}

/** Totals of a set of case results. */
export function summarize(author: string, results: readonly EvalCaseResult[]): EvalReport {
  const byCategory = Object.fromEntries(
    EVAL_CATEGORIES.map((category): [EvalCategory, { total: number; passed: number }] => {
      const mine = results.filter((result) => result.category === category);
      return [
        category,
        { total: mine.length, passed: mine.filter((result) => result.passed).length },
      ];
    }),
  );
  const passed = results.filter((result) => result.passed).length;
  const toolCalls = results.reduce((sum, result) => sum + result.toolCalls, 0);
  const latencies = results.map((result) => result.milliseconds).toSorted((a, b) => a - b);
  const usage: EvalUsage = {
    inputTokens: results.reduce((sum, result) => sum + (result.usage?.inputTokens ?? 0), 0),
    outputTokens: results.reduce((sum, result) => sum + (result.usage?.outputTokens ?? 0), 0),
    cacheReadTokens: results.reduce((sum, result) => sum + (result.usage?.cacheReadTokens ?? 0), 0),
  };
  const count = Math.max(results.length, 1);
  return {
    author,
    total: results.length,
    passed,
    successRate: passed / count,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- built from every category above
    byCategory: byCategory as EvalReport['byCategory'],
    toolCalls: { total: toolCalls, mean: toolCalls / count },
    replacedPlan: results.filter((result) => result.replacedPlan).length,
    latencyMs: {
      mean: latencies.reduce((sum, value) => sum + value, 0) / count,
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
    },
    usage,
    results,
  };
}

/** Runs every case, one at a time (a real model is rate limited; order keeps reports stable). */
export async function runEvals(
  cases: readonly EvalCase[],
  author: EvalAuthor,
  signal: AbortSignal = new AbortController().signal,
): Promise<EvalReport> {
  const results: EvalCaseResult[] = [];
  for (const evalCase of cases) {
    // oxlint-disable-next-line no-await-in-loop -- sequential on purpose (rate limits, stable order)
    results.push(await runCase(evalCase, author, signal));
  }
  return summarize(author.name, results);
}

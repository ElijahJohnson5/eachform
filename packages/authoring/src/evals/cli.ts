/**
 * Runs the authoring evals from a shell (manual or nightly; CI runs them as a test with the
 * scripted author):
 *
 *   node --conditions=@eachform/source packages/authoring/src/evals/cli.ts [options]
 *
 * --author scripted        the scripted answers (default)
 * --author env             the adapter `EACHFORM_AUTHORING_MODEL` configures (real model calls)
 * --mode tools|single-shot through the tool loop (default) or the single-shot turn
 * --only <id,...>          run only these cases
 * --category <name>        run only one category
 * --input-price <usd>      price per million input tokens, to report a cost
 * --output-price <usd>     price per million output tokens
 * --json                   print the whole report as JSON
 *
 * Exits 1 when a case fails.
 */

import { parseArgs } from 'node:util';

import { adapterFromEnv } from '../adapter-env.ts';
import { adapterAuthor, scriptedAuthor } from './authors.ts';
import { loadAnswers, loadCases } from './cases.ts';
import { runEvals } from './run.ts';
import { scriptedToolAdapter, toolLoopAuthor } from './tool-author.ts';
import type { EvalAuthor, EvalReport } from './types.ts';

const { values } = parseArgs({
  options: {
    author: { type: 'string', default: 'scripted' },
    mode: { type: 'string', default: 'tools' },
    only: { type: 'string' },
    category: { type: 'string' },
    'input-price': { type: 'string' },
    'output-price': { type: 'string' },
    json: { type: 'boolean', default: false },
  },
});

function authorFor(kind: string, mode: string): EvalAuthor {
  if (mode !== 'tools' && mode !== 'single-shot') {
    throw new TypeError('--mode must be `tools` or `single-shot`');
  }
  if (kind === 'scripted') {
    const answers = loadAnswers();
    return mode === 'tools'
      ? toolLoopAuthor('scripted', (caseId) => scriptedToolAdapter(answers, caseId))
      : scriptedAuthor(answers);
  }
  if (kind === 'env' && mode === 'tools') {
    return toolLoopAuthor('env', (_caseId, onUsage) => {
      const adapter = adapterFromEnv(process.env, onUsage);
      if (!adapter) throw new TypeError('set EACHFORM_AUTHORING_MODEL to run a real adapter');
      return adapter;
    });
  }
  if (kind === 'env') {
    return adapterAuthor((onUsage) => {
      const adapter = adapterFromEnv(process.env, onUsage);
      if (!adapter) throw new TypeError('set EACHFORM_AUTHORING_MODEL to run a real adapter');
      return adapter;
    });
  }
  throw new TypeError('--author must be `scripted` or `env`');
}

function costOf(report: EvalReport): string {
  const input = Number(values['input-price'] ?? Number.NaN);
  const output = Number(values['output-price'] ?? Number.NaN);
  if (Number.isNaN(input) || Number.isNaN(output))
    return 'cost: pass --input-price and --output-price';
  const usd = (report.usage.inputTokens * input + report.usage.outputTokens * output) / 1_000_000;
  return `cost: $${usd.toFixed(4)} (cache reads not priced)`;
}

function text(report: EvalReport): string {
  const lines = [
    `author: ${report.author}`,
    `passed: ${report.passed}/${report.total} (${(report.successRate * 100).toFixed(1)}%)`,
    ...Object.entries(report.byCategory).map(
      ([category, counts]) => `  ${category}: ${counts.passed}/${counts.total}`,
    ),
    `tool calls: ${report.toolCalls.total} (mean ${report.toolCalls.mean.toFixed(2)}), whole-plan replacements: ${report.replacedPlan}`,
    `latency ms: mean ${report.latencyMs.mean.toFixed(0)}, p50 ${report.latencyMs.p50.toFixed(0)}, p95 ${report.latencyMs.p95.toFixed(0)}`,
    `tokens: ${report.usage.inputTokens} in, ${report.usage.outputTokens} out, ${report.usage.cacheReadTokens} cache reads`,
    costOf(report),
  ];
  for (const result of report.results) {
    if (!result.passed) lines.push(`FAIL ${result.id}: ${result.failures.join(' | ')}`);
  }
  return `${lines.join('\n')}\n`;
}

const only = new Set((values.only ?? '').split(',').filter((id) => id !== ''));
const cases = loadCases().filter(
  (evalCase) =>
    (only.size === 0 || only.has(evalCase.id)) &&
    (values.category === undefined || evalCase.category === values.category),
);
const report = await runEvals(cases, authorFor(values.author, values.mode));
process.stdout.write(values.json ? `${JSON.stringify(report, null, 2)}\n` : text(report));
process.exitCode = report.passed === report.total ? 0 : 1;

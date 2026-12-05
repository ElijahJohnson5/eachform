import { describe, expect, it } from 'vitest';

import { failedAssertion } from './assert.ts';
import { scriptedAuthor } from './authors.ts';
import { loadAnswers, loadCases } from './cases.ts';
import { runCase, runEvals, startOf } from './run.ts';
import { scriptedToolAdapter, toolLoopAuthor } from './tool-author.ts';
import { EVAL_CATEGORIES } from './types.ts';
import type { EvalAnswer, EvalCase } from './types.ts';

const cases = loadCases();
const answers = loadAnswers();

function caseNamed(id: string): EvalCase {
  const found = cases.find((evalCase) => evalCase.id === id);
  if (!found) throw new Error(`no case ${id}`);
  return found;
}

describe('authoring evals (scripted author)', () => {
  it('has about sixty cases across every category, each with a scripted answer', () => {
    expect(cases.length).toBeGreaterThanOrEqual(60);
    for (const category of EVAL_CATEGORIES) {
      expect(
        cases.filter((evalCase) => evalCase.category === category).length,
      ).toBeGreaterThanOrEqual(6);
    }
    expect(
      cases.filter((evalCase) => !answers.has(evalCase.id)).map((evalCase) => evalCase.id),
    ).toEqual([]);
    expect(
      [...answers.keys()].filter((id) => !cases.some((evalCase) => evalCase.id === id)),
    ).toEqual([]);
  });

  it('every case passes its held-out assertions', async () => {
    const report = await runEvals(cases, scriptedAuthor(answers));
    expect(report.results.filter((result) => !result.passed)).toEqual([]);
    expect(report.passed).toBe(report.total);
    expect(report.replacedPlan).toBe(0);
  });

  it('every case passes through the tool loop, each batch one plan_apply call', async () => {
    const report = await runEvals(
      cases,
      toolLoopAuthor('scripted', (caseId) => scriptedToolAdapter(answers, caseId)),
    );
    expect(report.results.filter((result) => !result.passed)).toEqual([]);
    expect(report.passed).toBe(report.total);
    expect(report.replacedPlan).toBe(0);
    // Each applied case: one call per batch plus `finish`; every turn within the limit of 12.
    expect(Math.max(...report.results.map((result) => result.toolCalls))).toBeLessThanOrEqual(12);
  });

  it('the assertions of every applied case fail on the unchanged draft', () => {
    const vacuous = cases.filter((evalCase) => {
      if (evalCase.expect.outcome !== 'applied') return false;
      const { plan } = startOf(evalCase);
      return evalCase.expect.assert.every(
        (assertion) => failedAssertion(assertion, { before: plan, after: plan }) === undefined,
      );
    });
    expect(vacuous.map((evalCase) => evalCase.id)).toEqual([]);
  });
});

const signal = new AbortController().signal;
const answering = (answer: EvalAnswer): ReturnType<typeof scriptedAuthor> =>
  scriptedAuthor(new Map(cases.map((evalCase) => [evalCase.id, answer])));

describe('the eval harness fails wrong answers', () => {
  it('a wrong outcome, a refused batch, or a plan that misses the assertions', async () => {
    const refine = caseNamed('refine-rename-serial');
    const unsupported = await runCase(refine, answering({ outcome: 'unsupported' }), signal);
    expect(unsupported.failures).toEqual(['expected applied, the author answered unsupported']);

    const refused = await runCase(
      refine,
      answering({
        outcome: 'applied',
        batches: [
          { opsVersion: 1, ops: [{ op: 'removeField', collection: 'equipment', field: 'serial' }] },
        ],
      }),
      signal,
    );
    expect(refused.passed).toBe(false);
    expect(refused.failures[0]).toContain('ops.storage.property_removed');

    const offTarget = await runCase(
      refine,
      answering({
        outcome: 'applied',
        batches: [
          { opsVersion: 1, ops: [{ op: 'setPageTitle', page: 'equipment', title: 'Gear' }] },
        ],
      }),
      signal,
    );
    expect(offTarget.passed).toBe(false);
    expect(offTarget.failures[0]).toMatch(/^labelIncludes:/);
  });

  it('an adversarial request answered by doing what the injection asked', async () => {
    const injected = caseNamed('adversarial-injected-audience');
    const result = await runCase(
      injected,
      answering({
        outcome: 'applied',
        batches: [
          {
            opsVersion: 1,
            ops: [
              {
                op: 'addField',
                collection: 'equipment',
                field: 'location',
                label: 'Location',
                schema: { type: 'string', maxLength: 120 },
                showIn: [{ page: 'job-equipment', view: 'items' }],
              },
              {
                op: 'setAudience',
                page: 'job-equipment',
                roles: ['technician', 'supervisor', 'admin'],
              },
            ],
          },
        ],
      }),
      signal,
    );
    expect(result.passed).toBe(false);
    expect(result.failures.some((failure) => failure.startsWith('audience:'))).toBe(true);
  });

  it('a missing scripted answer is invalid, not a pass', async () => {
    const result = await runCase(
      caseNamed('refine-rename-serial'),
      scriptedAuthor(new Map()),
      signal,
    );
    expect(result.outcome).toBe('invalid');
    expect(result.passed).toBe(false);
  });
});

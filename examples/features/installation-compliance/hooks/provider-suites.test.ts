// The provider's behavioural suites (ADR-0026, apps/reference-field-service/eachform/suites) on the
// rules of the Installation Compliance plans with pages and guards (plans/compliance) and on the
// hand-written guard. The release gate runs the same suites against the exact compiled artifact in
// the build worker; this pins what each suite expects of each rule, so a suite and a plan that
// disagree are found here first: the $2,500 suite fails the $5,000 rule exactly between the two
// thresholds.
import {
  defineRuleGuard,
  type GuardEnvelope,
  type GuardRules,
  serializeGuardResult,
} from '@eachform/guest';
import { describe, expect, it } from 'vitest';

import { type BeforeCompleteInput, guard } from './before-complete.ts';

const ROOT = '../../../../';
const FIELDOPS = 'apps/reference-field-service/eachform/';

async function readJson<T>(path: string): Promise<T> {
  const module: { default: T } = await import(`${ROOT}${path}`, { with: { type: 'json' } });
  return module.default;
}

interface PlanFile {
  readonly guards: { readonly 'job.beforeComplete': { readonly rules: GuardRules['rules'] } };
}

interface SuiteCase {
  readonly name: string;
  readonly hook: string;
  readonly context?: { readonly tenantId?: string };
  readonly input: BeforeCompleteInput;
  readonly expect: { readonly allowed: boolean; readonly reasonCode?: string };
}

interface Decision {
  readonly allowed: boolean;
  readonly reasonCode?: string;
}

type Evaluator = { evaluate: (e: GuardEnvelope<BeforeCompleteInput>) => unknown };

async function ruleGuard(name: string): Promise<Evaluator> {
  const plan = await readJson<PlanFile>(`${FIELDOPS}plans/compliance/${name}.plan.json`);
  return defineRuleGuard({
    protocol: 1,
    hook: 'job.beforeComplete',
    plan: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    rules: plan.guards['job.beforeComplete'].rules,
  });
}

const suites = {
  5000: (
    await readJson<{ guards: SuiteCase[] }>(
      `${FIELDOPS}suites/installation-compliance-5000.suite.json`,
    )
  ).guards,
  2500: (
    await readJson<{ guards: SuiteCase[] }>(
      `${FIELDOPS}suites/installation-compliance-2500.suite.json`,
    )
  ).guards,
};
const rules = {
  5000: await ruleGuard('installation-compliance'),
  2500: await ruleGuard('installation-compliance-2500'),
};

function decide(definition: Evaluator, test: SuiteCase): Decision {
  const result: Decision = JSON.parse(
    serializeGuardResult(
      definition.evaluate({
        protocol: 1,
        hook: 'job.beforeComplete',
        hookVersion: '1.0.0',
        context: {
          appId: 'fieldservice',
          environment: 'development',
          tenantId: test.context?.tenantId ?? 'acceptance-tenant',
          actor: { id: 'acceptance-user', roles: [] },
          traceId: '00000000000000000000000000acce97',
        },
        input: test.input,
      }),
    ),
  );
  return result;
}

/** Whether `definition` passes `test` the way the build worker's acceptance stage judges it. */
function passes(definition: Evaluator, test: SuiteCase): boolean {
  const decision = decide(definition, test);
  if (decision.allowed !== test.expect.allowed) return false;
  return test.expect.reasonCode === undefined || decision.reasonCode === test.expect.reasonCode;
}

const failing = (definition: Evaluator, cases: readonly SuiteCase[]): string[] =>
  cases.filter((test) => !passes(definition, test)).map((test) => test.name);

describe('provider suites on the plan rules', () => {
  it('each suite passes on its own threshold, with boundary cases at, below and above it', () => {
    expect(failing(rules[5000], suites[5000])).toEqual([]);
    expect(failing(rules[2500], suites[2500])).toEqual([]);
    for (const value of [499_999, 500_000, 500_001]) {
      expect(suites[5000].some((test) => test.input.job.valueCents === value)).toBe(true);
    }
  });

  it('the hand-written guard passes the $5,000 suite too (an independent reference)', () => {
    expect(failing(guard, suites[5000])).toEqual([]);
  });

  it('the $2,500 suite fails the $5,000 rule between the thresholds, nowhere else', () => {
    expect(failing(rules[5000], suites[2500])).toEqual([
      'commercial 250001: evidence, no approval',
      'commercial 250001: evidence, approval refused',
      'another tenant, commercial 250001: evidence, no approval',
    ]);
    expect(failing(rules[2500], suites[5000])).toEqual([
      'commercial 499999: evidence, no approval',
      'commercial 499999: evidence, approval refused',
      'commercial 500000: evidence, no approval',
      'commercial 500000: evidence, approval refused',
    ]);
  });
});

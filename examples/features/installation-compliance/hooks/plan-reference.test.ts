// Reference comparison (ADR-0022): the hand-written guard (before-complete.ts) against the guard
// built from the Installation Compliance plan, on the same envelopes. The plan-built guard is the
// guest SDK's generic evaluator with the plan's rules as data, exactly as `eachform plan build`
// embeds them (`{ protocol: 1, hook, plan, rules }`, the rules verbatim; the plan digest is
// provenance only and not evaluated). The compiled modules are compared again by the build
// worker's acceptance stage and the managed e2e suite.
import {
  defineRuleGuard,
  type GuardEnvelope,
  type GuardRules,
  serializeGuardResult,
} from '@eachform/guest';
import { describe, expect, it } from 'vitest';

import { type BeforeCompleteInput, checkBeforeComplete, guard } from './before-complete.ts';

// JSON through dynamic imports (this package is typed for the guest: no Node types).
const ROOT = '../../../../';

async function readJson<T>(path: string): Promise<T> {
  const module: { default: T } = await import(`${ROOT}${path}`, { with: { type: 'json' } });
  return module.default;
}

interface PlanFile {
  readonly guards: { readonly 'job.beforeComplete': { readonly rules: GuardRules['rules'] } };
}

interface Decision {
  readonly allowed: boolean;
  readonly reasonCode?: string;
  readonly message?: string;
}

const PLANS = 'apps/reference-field-service/eachform/plans/guards/';

async function ruleGuard(name: string) {
  const plan = await readJson<PlanFile>(`${PLANS}${name}.plan.json`);
  return defineRuleGuard({
    protocol: 1,
    hook: 'job.beforeComplete',
    plan: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    rules: plan.guards['job.beforeComplete'].rules,
  });
}

const planned = await ruleGuard('installation-compliance');
const refined = await ruleGuard('installation-compliance-2500');

const shared = await readJson<{ cases: Readonly<Record<string, Decision>> }>(
  'protocol/fixtures/guards/installation-compliance.json',
);
const envelopes = await Promise.all(
  Object.keys(shared.cases).map(
    async (path) =>
      [
        path,
        await readJson<GuardEnvelope<BeforeCompleteInput>>(`protocol/fixtures/${path}`),
      ] as const,
  ),
);

const run =
  (definition: { evaluate: (e: GuardEnvelope<BeforeCompleteInput>) => unknown }) =>
  (envelope: GuardEnvelope<BeforeCompleteInput>): Decision =>
    JSON.parse(serializeGuardResult(definition.evaluate(envelope)));

const envelopeOf = (input: BeforeCompleteInput): GuardEnvelope<BeforeCompleteInput> => ({
  protocol: 1,
  hook: 'job.beforeComplete',
  hookVersion: '1.0.0',
  context: {
    appId: 'fieldservice',
    environment: 'development',
    tenantId: 'tenant-a',
    actor: { id: 'user_1', roles: ['technician'] },
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
  },
  input,
});

/** Commercial (and standard) jobs at a value, with photos, checklist and approval varied. */
function matrix(values: readonly number[]): BeforeCompleteInput[] {
  return values.flatMap((valueCents) =>
    (['commercial', 'standard'] as const).flatMap((kind) =>
      [0, 2, 3].flatMap((photos) =>
        [false, true].flatMap((checklistComplete) =>
          [null, false, true].map((approved) => ({
            job: { id: 'job_1', kind, valueCents, status: 'in_progress' },
            evidence: {
              verifiedPhotoRefs: Array.from({ length: photos }, (_, i) => ({ id: `ph_${i}` })),
              checklistComplete,
              supervisorApproval: approved === null ? null : { approved, approverId: 'user_9' },
            },
          })),
        ),
      ),
    ),
  );
}

// Where the threshold moved (above $2,500 up to $5,000, commercial, with photos and a checklist,
// without an approving supervisor) the refined plan denies what the reference allows; elsewhere
// both decide alike.
const refinedMatrix = matrix([249_999, 250_000, 250_001, 499_999, 500_000, 500_001]);
const moved = (input: BeforeCompleteInput): boolean =>
  input.job.kind === 'commercial' &&
  input.job.valueCents > 250_000 &&
  input.job.valueCents <= 500_000 &&
  input.evidence.verifiedPhotoRefs.length >= 3 &&
  input.evidence.checklistComplete &&
  input.evidence.supervisorApproval?.approved !== true;

describe('plan-built Installation Compliance guard against the hand-written reference', () => {
  it.each(envelopes)('%s: same decision, reason and message', (_path, envelope) => {
    expect(run(planned)(envelope)).toEqual(run(guard)(envelope));
  });

  it.each(matrix([0, 499_999, 500_000, 500_001, 9_007_199_254_740_991]))(
    'matrix %#: same decision, reason and message',
    (input) => {
      const envelope = envelopeOf(input);
      expect(run(planned)(envelope)).toEqual(run(guard)(envelope));
    },
  );

  it('the refined plan ($2,500) moves the threshold for exactly 6 matrix cases', () => {
    expect(refinedMatrix.filter(moved)).toHaveLength(3 * 2);
  });

  it.each(refinedMatrix.filter(moved))('refined %#: approval now required', (input) => {
    expect(checkBeforeComplete(input)).toEqual({ allowed: true });
    expect(run(refined)(envelopeOf(input))).toEqual({
      allowed: false,
      reasonCode: 'compliance.supervisor_approval_missing',
      message: 'supervisor approval required for commercial jobs over $2,500',
    });
  });

  // Elsewhere the decision and the reason are the reference's; only the approval message names
  // the refined threshold.
  it.each(refinedMatrix.filter((input) => !moved(input)))(
    'refined %#: same decision and reason as the reference',
    (input) => {
      const envelope = envelopeOf(input);
      const expected = run(guard)(envelope);
      const message =
        expected.reasonCode === 'compliance.supervisor_approval_missing'
          ? 'supervisor approval required for commercial jobs over $2,500'
          : expected.message;
      expect(run(refined)(envelope)).toEqual({ ...expected, message });
    },
  );
});

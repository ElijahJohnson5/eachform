import { type GuardEnvelope, serializeGuardResult } from '@eachform/guest';
import { describe, expect, it } from 'vitest';

import { type BeforeCompleteInput, checkBeforeComplete, guard } from './before-complete.ts';

// Shared expectations: the same file drives the reference rule in crates/protocol and
// packages/protocol and the compiled guard in crates/runtime. This package is typed for the
// guest (ES2020, no Node types), so fixtures are loaded with JSON imports instead of `node:fs`.
const FIXTURES = '../../../../protocol/fixtures/';

async function readFixture<T>(path: string): Promise<T> {
  const module: { default: T } = await import(`${FIXTURES}${path}`, { with: { type: 'json' } });
  return module.default;
}

interface Expected {
  readonly allowed: boolean;
  readonly reasonCode?: string;
}

interface GuardCases {
  readonly feature: string;
  readonly hook: string;
  readonly hookVersion: string;
  readonly cases: Readonly<Record<string, Expected>>;
}

const shared = await readFixture<GuardCases>('guards/installation-compliance.json');
const cases = await Promise.all(
  Object.entries(shared.cases).map(
    async ([path, expected]) =>
      [path, await readFixture<GuardEnvelope<BeforeCompleteInput>>(path), expected] as const,
  ),
);

/** Compares what the fixtures pin: `allowed` and `reasonCode` (`message` is free text). */
function decision({ allowed, reasonCode }: Expected): Expected {
  return reasonCode === undefined ? { allowed } : { allowed, reasonCode };
}

describe('installation-compliance job.beforeComplete (shared fixtures)', () => {
  it('covers the job.beforeComplete 1.0.0 cases, including the approval boundary', () => {
    expect(shared.hook).toBe('job.beforeComplete');
    expect(shared.hookVersion).toBe('1.0.0');
    expect(cases.length).toBeGreaterThanOrEqual(22);
    expect(
      shared.cases['valid/guard-envelope/jbc-commercial-500000-evidence-no-approval.json'],
    ).toEqual({ allowed: true });
    expect(shared.cases['valid/guard-envelope/jbc-commercial-500001-approval-null.json']).toEqual({
      allowed: false,
      reasonCode: 'compliance.supervisor_approval_missing',
    });
    expect(shared.cases['valid/guard-envelope/jbc-commercial-500000-no-evidence.json']).toEqual({
      allowed: false,
      reasonCode: 'compliance.photos_missing',
    });
  });

  // The approved rule (ADR-0021) at 499999, 500000 and 500001 cents, with the photos, the
  // checklist and the approval varied independently: evidence always, approval only above 500000.
  const values = [499_999, 500_000, 500_001] as const;
  const photoCounts = [2, 3] as const;
  const matrix = values.flatMap((valueCents) =>
    photoCounts.flatMap((photos) =>
      [false, true].flatMap((checklistComplete) =>
        [null, false, true].map((approved) => ({
          valueCents,
          photos,
          checklistComplete,
          approved,
        })),
      ),
    ),
  );
  it.each(matrix)(
    'commercial $valueCents cents, $photos photos, checklist $checklistComplete, approval $approved',
    ({ valueCents, photos, checklistComplete, approved }) => {
      const input: BeforeCompleteInput = {
        job: { id: 'job_1', kind: 'commercial', valueCents, status: 'in_progress' },
        evidence: {
          verifiedPhotoRefs: Array.from({ length: photos }, (_, i) => ({ id: `ph_${i}` })),
          checklistComplete,
          supervisorApproval: approved === null ? null : { approved, approverId: 'user_9' },
        },
      };
      const expected =
        photos < 3
          ? 'compliance.photos_missing'
          : !checklistComplete
            ? 'compliance.checklist_incomplete'
            : valueCents > 500_000 && approved !== true
              ? 'compliance.supervisor_approval_missing'
              : undefined;
      expect(decision(checkBeforeComplete(input))).toEqual(
        expected === undefined ? { allowed: true } : { allowed: false, reasonCode: expected },
      );
      // A standard job with the same evidence is never blocked.
      const standard = { ...input, job: { ...input.job, kind: 'standard' as const } };
      expect(checkBeforeComplete(standard)).toEqual({ allowed: true });
    },
  );

  it.each(cases)('%s', (_path, envelope, expected) => {
    expect(envelope.hook).toBe(shared.hook);
    // The rule on its own, and the guard as the guest glue runs it (validated serialization).
    expect(decision(checkBeforeComplete(envelope.input))).toEqual(decision(expected));
    const emitted: Expected = JSON.parse(serializeGuardResult(guard.evaluate(envelope)));
    expect(decision(emitted)).toEqual(decision(expected));
  });

  it('explains every denial', () => {
    const denials = cases.filter(([, , expected]) => !expected.allowed);
    expect(denials.length).toBeGreaterThan(0);
    for (const [, envelope] of denials) {
      expect(checkBeforeComplete(envelope.input).message).toMatch(/\S/);
    }
  });
});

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
  it('covers the job.beforeComplete 1.0.0 cases, including the 500000/500001 boundary', () => {
    expect(shared.hook).toBe('job.beforeComplete');
    expect(shared.hookVersion).toBe('1.0.0');
    expect(cases.length).toBeGreaterThanOrEqual(13);
    expect(shared.cases['valid/guard-envelope/jbc-commercial-500000-no-evidence.json']).toEqual({
      allowed: true,
    });
    expect(shared.cases['valid/guard-envelope/jbc-commercial-500001-no-evidence.json']).toEqual({
      allowed: false,
      reasonCode: 'compliance.photos_missing',
    });
  });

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

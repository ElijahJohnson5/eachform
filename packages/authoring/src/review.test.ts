// What a draft changes against its base (ADR-0023).
import type { FeaturePlan } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { changesOf } from './review.ts';
import { plans } from './test-fixtures.ts';

/** The same JSON with every object's keys in reverse order, as storage may return it. */
function reordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reordered);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .toReversed()
      .map(([key, item]) => [key, reordered(item)]),
  );
}

describe('changesOf', () => {
  it('sees no change when only the key order differs', () => {
    for (const plan of plans) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- committed, checked plans
      const base = plan as FeaturePlan;
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the same plan, reordered
      expect(changesOf(base, reordered(base) as FeaturePlan)).toEqual([]);
    }
  });

  it('names the choices a draft adds to an existing choice field', () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a committed, checked plan
    const base = plans[0] as FeaturePlan;
    const draft = structuredClone(base);
    const status = draft.collections?.['equipment']?.record.properties['status'];
    if (status?.type !== 'string' || !status.enum) throw new Error('no status choices');
    status.enum.splice(2, 0, 'awaiting_parts');
    expect(changesOf(base, draft)).toEqual([
      {
        kind: 'collection_fields',
        subject: 'equipment',
        before: null,
        after: {
          added: [],
          version: base.feature.version,
          choices: [{ field: 'Status', values: ['Awaiting parts'] }],
        },
      },
    ]);
  });
});

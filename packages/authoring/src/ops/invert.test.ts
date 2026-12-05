// Property-style tests of `invertOps`: random batches of every operation kind, generated from a
// seeded PRNG against the plan's own stable IDs, always restore the plan exactly when inverted.
import { canonicalize } from '@eachform/protocol';
import type { FeaturePlan } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { invertOps } from './invert.ts';
import { applySequence } from './sequence.ts';
import { batch, prng } from './test-generator.ts';
import { equipment, issues, scheduledRaw } from './test-support.ts';
import type { PlanOp } from './types.ts';

/** Whether inverting `ops` (applied to `start`) gives `start` back exactly. */
function restores(start: FeaturePlan, ops: readonly PlanOp[]): boolean {
  const forward = applySequence(start, ops, { published: null });
  const after = forward.states.at(-1);
  if (!forward.ok || after === undefined) return false;
  const back = applySequence(after, invertOps(start, ops), { published: null });
  return back.ok && canonicalize(back.states.at(-1)) === canonicalize(forward.states[0]);
}

const STARTS: readonly [string, FeaturePlan][] = [
  ['equipment', equipment],
  ['issues', issues],
  ['scheduled jobs', scheduledRaw],
];

describe('invertOps', () => {
  it.each(STARTS)('restores %s after 150 random batches', (_name, start) => {
    const failed: string[] = [];
    let operations = 0;
    for (let seed = 1; seed <= 150; seed += 1) {
      const random = prng(seed);
      const ops = batch(random, start, 1 + Math.floor(random() * 8));
      operations += ops.length;
      if (!restores(start, ops)) failed.push(JSON.stringify(ops));
    }
    expect(failed).toEqual([]);
    expect(operations).toBeGreaterThan(400);
  });

  it.each(STARTS)('inverts single operations of %s without replacing the plan', (_name, start) => {
    let fineGrained = 0;
    for (let seed = 1000; seed < 1300; seed += 1) {
      const [op] = batch(prng(seed), start, 1);
      if (op === undefined || op.op === 'replacePlan') continue;
      const replaced = invertOps(start, [op]).some((item) => item.op === 'replacePlan');
      expect({ op, replaced }).toEqual({ op, replaced: false });
      fineGrained += 1;
    }
    expect(fineGrained).toBeGreaterThan(100);
  });

  it('inverts replacePlan to replacePlan of the plan before', () => {
    expect(invertOps(equipment, [{ op: 'replacePlan', plan: issues }])).toEqual([
      { op: 'replacePlan', plan: equipment },
    ]);
  });

  it('refuses a batch that does not apply', () => {
    expect(() => invertOps(equipment, [{ op: 'removePage', page: 'nowhere' }])).toThrow(
      /does not apply/,
    );
  });
});

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { blankPlan } from './blank.ts';
import { applied, lines, pins } from './test-support.ts';
import type { PlanOp } from './types.ts';

/** The member `key` of an object anywhere in `value`. */
function find(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  if (Object.hasOwn(value, key)) return Reflect.get(value, key);
  for (const member of Object.values(value)) {
    const found = find(member, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The "Add something here" eval batch: a collection, a page that adds to it, a job-page panel. */
function placeBatch(): PlanOp[] {
  const script: unknown = JSON.parse(
    readFileSync(new URL('../../evals/scripted.json', import.meta.url), 'utf8'),
  );
  const ops = find(find(script, 'place-create-equipment-here'), 'ops');
  if (!Array.isArray(ops)) throw new Error('no place-create-equipment-here batch');
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the eval's checked batch
  return ops as PlanOp[];
}

describe('changelog lines for a panel on a page of the app', () => {
  it('name the place as the contract describes it, and why a permission is asked for', () => {
    const result = applied(blankPlan('job-equipment', pins), placeBatch());
    const said = lines(result);
    expect(said).toContain(
      'Added the panel “Equipment on this job” to the sidebar of the job details page',
    );
    expect(said.some((line) => line.includes('job.details'))).toBe(false);
    expect(said).toContain(
      "Now requests the permission “Record an installation inspection of a job the user works on (the job's checklist)”, needed to show a panel in the sidebar of the job details page",
    );
    // A permission only the panel's slot needs says so.
    expect(
      said
        .filter((line) => line.startsWith('Now requests the permission'))
        .map((line) => line.split('”')[1]),
    ).toEqual([
      ', needed to show a panel in the sidebar of the job details page',
      ', needed to show a panel in the sidebar of the job details page',
    ]);
  });
});

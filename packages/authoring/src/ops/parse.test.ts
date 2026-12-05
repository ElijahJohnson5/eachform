import { describe, expect, it } from 'vitest';

import { applyOps, opProblemLine } from './apply.ts';
import { parsePlanOps } from './parse.ts';
import { catalog, contract, equipment } from './test-support.ts';

const batch = (...ops: unknown[]): unknown => ({ opsVersion: 1, ops });

/** The pointer and message of each problem. */
function problems(value: unknown): string[] {
  const parsed = parsePlanOps(value);
  if (parsed.ok) return [];
  return parsed.problems.map(
    (problem) => `${problem.op ?? '-'} ${problem.pointer ?? ''}: ${problem.message}`,
  );
}

describe('parsePlanOps', () => {
  it('accepts a valid batch, and the result applies', () => {
    const parsed = parsePlanOps(
      batch(
        {
          op: 'setFieldLabel',
          collection: 'equipment',
          field: 'serial',
          label: 'Serial / asset tag',
        },
        { op: 'setViewFilter', page: 'job-equipment', view: 'items', where: null, limit: 20 },
        { op: 'setAudience', page: 'equipment', roles: null },
      ),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const result = applyOps(equipment, parsed.batch.ops, {
      catalog,
      contract,
      published: equipment,
    });
    expect(result.ok).toBe(true);
  });

  it('refuses another envelope, version or length', () => {
    expect(problems([])).toEqual(['- : a batch must be exactly { opsVersion, ops }']);
    expect(problems({ opsVersion: 2, ops: [] })).toEqual([
      '- /opsVersion: opsVersion 2 is not supported',
    ]);
    expect(problems(batch())).toEqual(['- /ops: ops must be a list of 1 to 40 operations']);
    expect(problems({ ...Object(batch({ op: 'removePage', page: 'a' })), extra: 1 })).toHaveLength(
      1,
    );
  });

  it('names the operation and member of every problem', () => {
    expect(
      problems(
        batch(
          { op: 'renamePage', page: 'equipment' },
          { op: 'removePage' },
          { op: 'removePage', page: 'equipment', force: true },
          { op: 'removePage', page: 'Not A Page' },
        ),
      ),
    ).toEqual([
      expect.stringMatching(/^0 \/ops\/0\/op: unknown operation "renamePage"/),
      '1 /ops/1: removePage needs `page`',
      '2 /ops/2/force: removePage has no member `force`',
      expect.stringMatching(/^3 \/ops\/3\/page: page/),
    ]);
  });

  it('checks plan parts against the feature-plan schema, pointing inside the member', () => {
    const found = problems(
      batch(
        {
          op: 'addView',
          page: 'equipment',
          view: { id: 'more', kind: 'list', collection: 'equipment', fields: [{ label: 'Name' }] },
        },
        { op: 'setNavigation', page: 'equipment', navigation: { label: '', order: 1 } },
        {
          op: 'addField',
          collection: 'equipment',
          field: 'tag',
          label: 'Tag',
          schema: { type: 'text' },
        },
        { op: 'setFieldLabel', collection: 'equipment', field: 'serial', label: 'Line‮one' },
      ),
    );
    expect(found.map((line) => line.split(':')[0])).toEqual([
      expect.stringMatching(/^0 \/ops\/0\/view\/fields\/0/),
      '1 /ops/1/navigation/label',
      expect.stringMatching(/^2 \/ops\/2\/schema/),
      '3 /ops/3/label',
    ]);
  });

  it('accepts null only where it removes, and checks view references', () => {
    expect(problems(batch({ op: 'setPageTitle', page: 'equipment', title: null }))).toHaveLength(1);
    expect(problems(batch({ op: 'setAudience', page: 'equipment', roles: null }))).toEqual([]);
    expect(
      problems(
        batch({
          op: 'addField',
          collection: 'equipment',
          field: 'tag',
          label: 'Tag',
          schema: { type: 'string' },
          showIn: [{ page: 'job-equipment', view: 'Items' }, { page: 'job-equipment' }],
        }),
      ).map((line) => line.split(':')[0]),
    ).toEqual(['0 /ops/0/showIn/0/view', '0 /ops/0/showIn/1']);
  });

  it('validates a replacement plan as a whole plan', () => {
    const { pins: _pins, ...withoutPins } = equipment;
    expect(problems(batch({ op: 'replacePlan', plan: withoutPins }))).toEqual([
      expect.stringMatching(/^0 \/ops\/0\/plan: plan/),
    ]);
    expect(problems(batch({ op: 'replacePlan', plan: equipment }))).toEqual([]);
  });

  it('formats problems for a model repair', () => {
    const parsed = parsePlanOps(batch({ op: 'removePage' }));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.problems.map((problem) => opProblemLine(problem))).toEqual([
      'op 0: ops.parse at /ops/0: removePage needs `page`. Instead: Add `page`.',
    ]);
  });
});

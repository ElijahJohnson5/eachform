import { describe, expect, it } from 'vitest';

import { rebaseOps, REBASED_NOTE } from './rebase.ts';
import { applied, catalog, contract, equipment, lines, outOfService } from './test-support.ts';
import type { PlanOp } from './types.ts';

const inputs = { catalog, contract, published: null, authoredOn: equipment };

describe('rebaseOps', () => {
  it('re-applies a batch by stable IDs on top of another window’s changes', () => {
    const newer = applied(equipment, [
      { op: 'setPageTitle', page: 'job-equipment', title: 'Equipment on the job' },
    ]).plan;
    const ops: PlanOp[] = [
      {
        op: 'addField',
        collection: 'equipment',
        field: 'assetTag',
        label: 'Asset tag',
        schema: { type: 'string', maxLength: 64 },
        showIn: [{ page: 'job-equipment', view: 'items' }],
      },
      {
        op: 'setFieldLabel',
        collection: 'equipment',
        field: 'serial',
        label: 'Serial / asset tag',
      },
    ];
    const result = rebaseOps(newer, ops, inputs);
    expect(result.ok).toBe(true);
    expect(result.conflicts).toEqual([]);
    expect(result.plan.pages['job-equipment']?.title).toBe('Equipment on the job');
    expect(lines(result)).toEqual([
      'Added field “Asset tag” (optional text) to Equipment, shown on Equipment on this job',
      'Renamed “Serial” and “Serial number” to “Serial / asset tag”',
    ]);
    expect(REBASED_NOTE).toBe('Applied on top of changes made in another window');
  });

  it('names an operation whose field was removed', () => {
    const newer = applied(equipment, [
      { op: 'removeField', collection: 'equipment', field: 'serial' },
    ]).plan;
    const result = rebaseOps(
      newer,
      [
        {
          op: 'setFieldLabel',
          collection: 'equipment',
          field: 'serial',
          label: 'Serial / asset tag',
        },
      ],
      inputs,
    );
    expect(result.ok).toBe(false);
    expect(result.plan).toEqual(newer);
    expect(result.conflicts).toEqual([
      {
        op: 0,
        code: 'ops.missing.field',
        text: 'Your rename of “Serial” no longer applies: the field was removed',
      },
    ]);
  });

  it('names an operation whose page was removed, or whose new page already exists', () => {
    const newer = applied(equipment, [
      { op: 'removePage', page: 'equipment-attention' },
      { op: 'addPage', page: 'equipment-out-of-service', definition: outOfService },
    ]).plan;
    const removed = rebaseOps(
      newer,
      [
        {
          op: 'setViewFields',
          page: 'equipment-attention',
          view: 'view',
          fields: [{ label: 'Name', value: { field: 'name' } }],
        },
      ],
      inputs,
    );
    expect(removed.conflicts.map((conflict) => conflict.text)).toEqual([
      'Your change to the fields on Equipment needing attention no longer applies: the page was removed',
    ]);
    const added = rebaseOps(
      newer,
      [{ op: 'addPage', page: 'equipment-out-of-service', definition: outOfService }],
      inputs,
    );
    expect(added.conflicts.map((conflict) => conflict.text)).toEqual([
      'Your new page “Out-of-service equipment” no longer applies: the latest draft already has it',
    ]);
  });

  it('reports checker problems without conflicts when every element still exists', () => {
    const newer = applied(equipment, [
      { op: 'setViewFilter', page: 'equipment-attention', view: 'view', where: null },
      { op: 'setIndexes', collection: 'equipment', indexes: ['jobId'] },
    ]).plan;
    const result = rebaseOps(
      newer,
      [
        {
          op: 'setViewFilter',
          page: 'equipment-attention',
          view: 'view',
          where: { status: { const: 'ok' } },
        },
      ],
      inputs,
    );
    expect(result.ok).toBe(false);
    expect(result.conflicts).toEqual([]);
    expect(result.problems.map((problem) => `${problem.op} ${problem.code}`)).toEqual([
      '0 plan.query.not_indexed',
    ]);
  });
});

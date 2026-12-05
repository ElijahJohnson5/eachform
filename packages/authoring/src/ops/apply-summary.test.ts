import type { PlanSummaryTile, SummaryView } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { apply, applied, equipment, errors, lines, roundTrip } from './test-support.ts';
import type { PlanOp } from './types.ts';

const TILES: PlanSummaryTile[] = [
  {
    id: 'attention',
    label: 'Needing attention',
    op: 'count',
    where: { status: { const: 'needs_attention' } },
    link: { label: 'View them', page: 'equipment-attention' },
  },
  { id: 'all', label: 'All equipment', op: 'count' },
  {
    id: 'out',
    label: 'Out of service',
    op: 'count',
    where: { status: { const: 'out_of_service' } },
  },
];

const SUMMARY: SummaryView = {
  id: 'glance',
  kind: 'summary',
  collection: 'equipment',
  tiles: TILES,
  groups: [{ id: 'bystatus', label: 'Equipment by status', op: 'count', by: 'status' }],
};

const addSummary: PlanOp = { op: 'addView', page: 'equipment', view: SUMMARY, before: 'view' };

describe('summaries', () => {
  it('adds a summary with addView and says what it shows', () => {
    const { forward, inverse } = roundTrip(equipment, [addSummary]);
    expect(lines(forward)).toEqual(['Added a summary to Equipment: 3 tiles, grouped by status']);
    expect(inverse).toEqual([{ op: 'removeView', page: 'equipment', view: 'glance' }]);
    expect(forward.plan.pages['equipment']?.views?.[0]).toEqual(SUMMARY);
  });

  it('renames and reorders tiles in one operation, and undoes it', () => {
    const base = applied(equipment, [addSummary]).plan;
    const [attention, all, out] = TILES;
    if (!attention || !all || !out) throw new Error('tiles');
    const reordered: PlanOp = {
      op: 'setSummaryTiles',
      page: 'equipment',
      view: 'glance',
      tiles: [all, { ...attention, label: 'Needs a look' }, out],
    };
    const { forward, inverse } = roundTrip(base, [reordered]);
    expect(lines(forward)).toEqual([
      'Renamed “Needing attention” to “Needs a look” on “Equipment”',
      'Reordered the tiles on “Equipment”',
    ]);
    expect(inverse).toEqual([{ ...reordered, tiles: TILES }]);
  });

  it('says what changed in tiles and breakdowns', () => {
    const base = applied(equipment, [addSummary]).plan;
    const [attention, all] = TILES;
    if (!attention || !all) throw new Error('tiles');
    const tiles = applied(base, [
      {
        op: 'setSummaryTiles',
        page: 'equipment',
        view: 'glance',
        tiles: [
          { ...attention, where: { status: { const: 'ok' } } },
          { ...all, link: { label: 'Open', page: 'equipment' } },
          { id: 'jobs', label: 'Jobs', op: 'count' },
        ],
      },
    ]);
    expect(lines(tiles)).toEqual([
      'Changed what “Needing attention” counts on “Equipment”',
      '“All equipment” on “Equipment” now links to Equipment',
      'Added the tile “Jobs” to “Equipment”',
      'Removed the tile “Out of service” from “Equipment”',
    ]);
    const groups = applied(base, [
      { op: 'setSummaryGroups', page: 'equipment', view: 'glance', groups: [] },
    ]);
    expect(lines(groups)).toEqual(['Removed the breakdown “Equipment by status” from “Equipment”']);
    expect(groups.plan.pages['equipment']?.views?.[0]).not.toHaveProperty('groups');
  });

  it('refuses tiles on a view that is not a summary, and fields or links on a summary', () => {
    const base = applied(equipment, [addSummary]).plan;
    expect(
      errors(
        apply(base, [{ op: 'setSummaryTiles', page: 'equipment', view: 'view', tiles: TILES }]),
      ),
    ).toEqual(['0 ops.view.kind']);
    expect(
      errors(apply(base, [{ op: 'setViewFields', page: 'equipment', view: 'glance', fields: [] }])),
    ).toEqual(['0 ops.summary.entries']);
    expect(
      errors(
        apply(base, [
          {
            op: 'addLink',
            page: 'equipment',
            view: 'glance',
            link: { label: 'Edit', page: 'equipment-edit' },
          },
        ]),
      ),
    ).toEqual(['0 ops.summary.entries']);
  });

  it('checks the new tiles: a sum of a text field is refused', () => {
    const base = applied(equipment, [addSummary]).plan;
    const result = apply(base, [
      {
        op: 'setSummaryTiles',
        page: 'equipment',
        view: 'glance',
        tiles: [{ id: 'names', label: 'Names', op: 'sum', field: 'name' }],
      },
    ]);
    expect(errors(result)).toEqual(['0 plan.summary.sum_field']);
  });

  it('filters a summary like a list, without a limit', () => {
    const base = applied(equipment, [addSummary]).plan;
    const filter: PlanOp = {
      op: 'setViewFilter',
      page: 'equipment',
      view: 'glance',
      where: { status: { const: 'out_of_service' } },
    };
    roundTrip(base, [filter]);
    expect(errors(apply(base, [{ ...filter, limit: 10 }]))).toEqual(['0 ops.view.kind']);
  });

  it('drops tile links with a removed page, and puts them back on undo', () => {
    const base = applied(equipment, [addSummary]).plan;
    const { forward, inverse } = roundTrip(base, [
      { op: 'removePage', page: 'equipment-attention' },
    ]);
    const view = forward.plan.pages['equipment']?.views?.[0];
    expect(view?.kind === 'summary' ? view.tiles?.[0]?.link : 'not a summary').toBeUndefined();
    expect(inverse.map((op) => op.op)).toContain('setSummaryTiles');
  });
});

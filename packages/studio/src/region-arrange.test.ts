import { describe, expect, it } from 'vitest';

import {
  arrangementOf,
  beside,
  cellKey,
  hiddenBlocks,
  joinAbove,
  moveSideways,
  moveVertically,
  ownRow,
  placePanel,
  previewTree,
  remove,
  saveBatch,
  show,
  toRow,
  unplacedPanels,
  usualArrangement,
} from './region-arrange.ts';
import type { Arrangement } from './region-arrange.ts';
import type { RegionOutline } from './types.ts';

const EQUIPMENT_VIEW = {
  id: 'equipment',
  kind: 'list',
  collection: 'equipment',
  title: 'Equipment',
};

const REGION: RegionOutline = {
  name: 'job.details.main',
  label: 'The job page',
  blocks: [
    { block: 'jobSummary', label: 'Summary' },
    { block: 'jobPhotos', label: 'Photos' },
    { block: 'jobChecklist', label: 'Checklist' },
  ],
  layout: null,
  panels: [{ id: 'equipment', title: 'Equipment', view: EQUIPMENT_VIEW }],
};

const keys = (arrangement: Arrangement): string[][] =>
  arrangement.rows.map((row) => row.map(cellKey));

describe('arranging a region', () => {
  it('starts from the usual layout, one card per row', () => {
    expect(keys(arrangementOf(REGION))).toEqual([
      ['block:jobSummary'],
      ['block:jobPhotos'],
      ['block:jobChecklist'],
    ]);
  });

  it('reads the draft’s layout back', () => {
    const region: RegionOutline = {
      ...REGION,
      layout: {
        layout: [{ cells: [{ block: 'jobChecklist' }, { view: 'equipment' }] }],
        views: [EQUIPMENT_VIEW],
      },
    };
    const arrangement = arrangementOf(region);
    expect(keys(arrangement)).toEqual([['block:jobChecklist', 'view:equipment']]);
    expect(hiddenBlocks(region, arrangement)).toEqual(['jobSummary', 'jobPhotos']);
    expect(unplacedPanels(region, arrangement)).toEqual([]);
  });

  it('moves cards between and within rows', () => {
    const usual = usualArrangement(REGION);
    const first = moveVertically(
      moveVertically(usual, 'block:jobChecklist', -1),
      'block:jobChecklist',
      -1,
    );
    expect(keys(first)[0]).toEqual(['block:jobChecklist']);
    // Off the top: nothing changes.
    expect(moveVertically(first, 'block:jobChecklist', -1)).toBe(first);
    const paired = joinAbove(first, 'block:jobSummary');
    expect(keys(paired)).toEqual([['block:jobChecklist', 'block:jobSummary'], ['block:jobPhotos']]);
    expect(keys(moveSideways(paired, 'block:jobSummary', -1))[0]).toEqual([
      'block:jobSummary',
      'block:jobChecklist',
    ]);
    // Down from a shared row gives the card its own row just below.
    expect(keys(moveVertically(paired, 'block:jobSummary', 1))).toEqual([
      ['block:jobChecklist'],
      ['block:jobSummary'],
      ['block:jobPhotos'],
    ]);
    expect(keys(ownRow(paired, 'block:jobChecklist'))).toEqual([
      ['block:jobSummary'],
      ['block:jobChecklist'],
      ['block:jobPhotos'],
    ]);
  });

  it('fits at most three cards side by side', () => {
    let arrangement = beside(usualArrangement(REGION), 'block:jobPhotos', 'block:jobSummary');
    arrangement = beside(arrangement, 'block:jobChecklist', 'block:jobPhotos');
    expect(keys(arrangement)).toEqual([
      ['block:jobSummary', 'block:jobPhotos', 'block:jobChecklist'],
    ]);
    const full = placePanel(arrangement, 'equipment', 'block:jobSummary');
    // No room beside: the list gets its own row at the end.
    expect(keys(full)[1]).toEqual(['view:equipment']);
  });

  it('hides and shows cards, but never the last one', () => {
    const one = remove(remove(usualArrangement(REGION), 'block:jobSummary'), 'block:jobPhotos');
    expect(keys(one)).toEqual([['block:jobChecklist']]);
    expect(remove(one, 'block:jobChecklist')).toBe(one);
    expect(keys(show(one, 'jobSummary'))).toEqual([['block:jobChecklist'], ['block:jobSummary']]);
    expect(
      keys(toRow(one, 'block:jobPhotos', 0, { kind: 'block', block: 'jobPhotos' }))[0],
    ).toEqual(['block:jobPhotos']);
  });

  it('saves the arrangement as one replaceRegion batch with the views it places', () => {
    let arrangement = moveVertically(usualArrangement(REGION), 'block:jobChecklist', -1);
    arrangement = moveVertically(arrangement, 'block:jobChecklist', -1);
    arrangement = placePanel(arrangement, 'equipment', 'block:jobChecklist');
    arrangement = remove(arrangement, 'block:jobSummary');
    expect(saveBatch(REGION, arrangement, false)).toEqual({
      opsVersion: 1,
      ops: [
        {
          op: 'replaceRegion',
          region: 'job.details.main',
          definition: {
            layout: [
              { cells: [{ block: 'jobChecklist' }, { view: 'equipment' }] },
              { cells: [{ block: 'jobPhotos' }] },
            ],
            views: [EQUIPMENT_VIEW],
          },
        },
      ],
    });
    // Back to the usual layout drops the draft's layout.
    expect(saveBatch(REGION, usualArrangement(REGION), true)).toMatchObject({
      ops: [{ op: 'replaceRegion', definition: null }],
    });
  });

  it('previews in place: saved content as lowered, new content as a note', () => {
    const saved = {
      protocol: 1,
      data: { equipment: { query: { collection: 'equipment' } } },
      root: {
        type: 'stack',
        children: [
          {
            type: 'columns',
            children: [
              { type: 'hostBlock', block: 'jobChecklist' },
              { type: 'list', items: { bind: 'data.equipment.items' } },
            ],
          },
        ],
      },
    };
    const arrangement = placePanel(usualArrangement(REGION), 'equipment', 'block:jobPhotos');
    const tree = previewTree(REGION, arrangement, saved);
    expect(tree.data).toEqual(saved.data);
    expect(tree.root).toMatchObject({
      type: 'stack',
      children: [
        { type: 'hostBlock', block: 'jobSummary' },
        {
          type: 'columns',
          children: [
            { type: 'hostBlock', block: 'jobPhotos' },
            { type: 'list', items: { bind: 'data.equipment.items' } },
          ],
        },
        { type: 'hostBlock', block: 'jobChecklist' },
      ],
    });
    const unsaved = previewTree(REGION, arrangement, undefined);
    expect(JSON.stringify(unsaved.root)).toContain('Shows here with your data once you save.');
  });
});

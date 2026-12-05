/**
 * Summaries over field kinds: a sum of a money field shows as money in the field's currency, and
 * a breakdown by a choice field reads the labels the plan's forms and lists give it.
 */

import { parseDocument } from '@eachform/protocol';
import type { FeaturePlan, SummaryView, UiTree } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { checkPlan } from './check.ts';
import { lowerPlan } from './lower.ts';
import { storageHost, storagePlan } from './test-plans.ts';

const HOST = storageHost((catalog) => {
  if (catalog.storage) catalog.storage.fieldTypes = [...catalog.storage.fieldTypes, 'money'];
});

/** Notes with an amount, a summary summing it and grouping by state, and labelled states. */
function plan(edit: (view: SummaryView) => void = () => undefined): FeaturePlan {
  const built = storagePlan(HOST);
  const notes = built.collections?.['notes'];
  if (!notes) throw new Error('no notes');
  notes.record.properties['estimate'] = {
    type: 'integer',
    kind: 'money',
    currency: 'EUR',
    minimum: 0,
  };
  const page = built.pages['job-notes'];
  if (!page) throw new Error('no page');
  const [list] = page.views ?? [];
  if (list === undefined || !('fields' in list) || !('collection' in list)) throw new Error('list');
  list.fields.push({
    label: 'State',
    value: { field: 'state' },
    options: { open: 'Still open' },
  });
  const view: SummaryView = {
    id: 'glance',
    kind: 'summary',
    collection: 'notes',
    where: { jobId: { context: 'jobId' } },
    tiles: [{ id: 'estimated', label: 'Estimated', op: 'sum', field: 'estimate' }],
    groups: [{ id: 'bystate', label: 'By state', op: 'count', by: 'state' }],
  };
  edit(view);
  page.views = [view, ...(page.views ?? [])];
  return built;
}

function summaryOf(built: FeaturePlan): unknown {
  const text =
    lowerPlan(built, HOST.catalog).files.find((file) => file.path === 'pages/job-notes.json')
      ?.text ?? '';
  const tree: UiTree = parseDocument('ui-tree', new TextEncoder().encode(text));
  return JSON.stringify(tree.root).includes('"summary"')
    ? Reflect.get(tree.root, 'children')?.[0]
    : undefined;
}

const codes = (built: FeaturePlan): string[] =>
  checkPlan({ plan: built, catalog: HOST.catalog, contract: HOST.contract }).diagnostics.map(
    (d) => `${d.code} ${d.pointer}`,
  );

describe('summaries over field kinds', () => {
  it('show a sum of a money field in its currency and a choice breakdown by its labels', () => {
    const built = plan();
    expect(codes(built)).toEqual([]);
    expect(summaryOf(built)).toMatchObject({
      type: 'summary',
      tiles: [{ measure: 'estimated', label: 'Estimated', format: 'money', currency: 'EUR' }],
      groups: [{ measure: 'bystate', label: 'By state', options: { open: 'Still open' } }],
    });
  });

  it('keep what the author wrote, and refuse another currency for a money field', () => {
    const own = plan((view) => {
      const [tile] = view.tiles ?? [];
      const [group] = view.groups ?? [];
      if (tile) tile.format = 'money';
      if (group) group.options = { closed: 'Done' };
    });
    expect(codes(own)).toEqual([]);
    expect(summaryOf(own)).toMatchObject({
      tiles: [{ format: 'money', currency: 'EUR' }],
      groups: [{ options: { closed: 'Done' } }],
    });
    const other = plan((view) => {
      const [tile] = view.tiles ?? [];
      if (tile) Object.assign(tile, { format: 'money', currency: 'USD' });
    });
    expect(codes(other)).toEqual([
      'plan.summary.currency /pages/job-notes/views/0/tiles/0/currency',
    ]);
  });
});

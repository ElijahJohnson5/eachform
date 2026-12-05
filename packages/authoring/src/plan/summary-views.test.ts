/**
 * Summary views (ADR-0036): what the plan checker accepts and refuses, and what they lower to.
 */

import { parseDocument } from '@eachform/protocol';
import type { SummaryView, UiTree } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { checkStorage, codes, notes, pageOf, STORAGE_HOST } from './check-test-support.ts';
import type { Plan } from './check-test-support.ts';
import { checkPlan } from './check.ts';
import { lowerPlan } from './lower.ts';
import { storageHost, storagePlan } from './test-plans.ts';

/** Notes get a numeric `minutes` and an integer `costCents`; `job-notes` starts with a summary. */
function summarize(plan: Plan, edit: (view: SummaryView) => void = () => undefined): void {
  const record = notes(plan).record;
  record.properties['minutes'] = { type: 'number', minimum: 0 };
  record.properties['costCents'] = { type: 'integer', minimum: 0 };
  const view: SummaryView = {
    id: 'glance',
    kind: 'summary',
    title: 'At a glance',
    collection: 'notes',
    where: { jobId: { context: 'jobId' } },
    tiles: [
      {
        id: 'open',
        label: 'Open notes',
        op: 'count',
        where: { state: { const: 'open' } },
        link: { label: 'View open notes', page: 'open-notes' },
      },
      {
        id: 'cost',
        label: 'Cost',
        op: 'sum',
        field: 'costCents',
        format: 'money',
        currency: 'USD',
      },
      { id: 'minutes', label: 'Minutes', op: 'sum', field: 'minutes' },
    ],
    groups: [
      {
        id: 'bystate',
        label: 'Notes by state',
        op: 'count',
        by: 'state',
        top: 4,
        options: { open: 'Open', closed: 'Closed' },
      },
    ],
  };
  edit(view);
  const page = pageOf(plan, 'job-notes');
  page.views = [view, ...(page.views ?? [])];
}

const tileOf = (view: SummaryView, index: number) => {
  const tile = view.tiles?.[index];
  if (!tile) throw new Error(`no tile ${index}`);
  return tile;
};

const AT = '/pages/job-notes/views/0';

describe('summary view checks', () => {
  it('accepts counts, sums, money, filters, groups and literal tile links', () => {
    expect(codes(checkStorage((plan) => summarize(plan)))).toEqual([]);
  });

  it('refuses an empty summary and ids used twice', () => {
    const empty = checkStorage((plan) => {
      summarize(plan, (view) => {
        delete view.tiles;
        delete view.groups;
      });
    });
    expect(codes(empty)).toEqual([`plan.summary.empty ${AT}`]);
    const twice = checkStorage((plan) => {
      summarize(plan, (view) => {
        if (view.groups?.[0]) view.groups[0].id = 'open';
      });
    });
    expect(codes(twice)).toEqual([`plan.summary.id ${AT}/groups/0/id`]);
  });

  it('sums only numeric fields and counts no field', () => {
    const result = checkStorage((plan) => {
      summarize(plan, (view) => {
        tileOf(view, 0).field = 'title';
        tileOf(view, 1).field = 'title';
        delete tileOf(view, 2).field;
      });
    });
    expect(codes(result)).toEqual([
      `plan.summary.count_field ${AT}/tiles/0/field`,
      `plan.summary.sum_field ${AT}/tiles/1/field`,
      `plan.summary.sum_field ${AT}/tiles/2`,
    ]);
    const unknown = checkStorage((plan) => {
      summarize(plan, (view) => {
        tileOf(view, 2).field = 'nowhere';
      });
    });
    expect(codes(unknown)).toEqual([`plan.field.unknown ${AT}/tiles/2/field`]);
  });

  it('shows money only for an integer sum with a currency', () => {
    const result = checkStorage((plan) => {
      summarize(plan, (view) => {
        Object.assign(tileOf(view, 0), { format: 'money', currency: 'USD' });
        delete tileOf(view, 1).currency;
        Object.assign(tileOf(view, 2), { format: 'money', currency: 'EUR' });
        if (view.groups?.[0]) view.groups[0].currency = 'USD';
      });
    });
    expect(codes(result)).toEqual([
      `plan.summary.money ${AT}/tiles/0/format`,
      `plan.summary.currency ${AT}/tiles/1/format`,
      `plan.summary.money ${AT}/tiles/2/field`,
      `plan.summary.currency ${AT}/groups/0/currency`,
    ]);
  });

  it('filters and groups by indexed fields only', () => {
    const result = checkStorage((plan) => {
      summarize(plan, (view) => {
        tileOf(view, 0).where = { priority: { const: 1 } };
        if (view.groups?.[0]) {
          view.groups[0].by = 'done';
          delete view.groups[0].options;
        }
        view.where = { title: { const: 'x' } };
      });
    });
    expect(codes(result)).toEqual([
      `plan.query.not_indexed ${AT}/where/title`,
      `plan.query.not_indexed ${AT}/tiles/0/where/priority`,
      `plan.query.not_indexed ${AT}/groups/0/by`,
    ]);
  });

  it('checks filter literals and group labels against the field', () => {
    const result = checkStorage((plan) => {
      summarize(plan, (view) => {
        tileOf(view, 0).where = { state: { const: 'archived' } };
        if (view.groups?.[0]) view.groups[0].options = { open: 'Open', gone: 'Gone' };
      });
    });
    expect(codes(result)).toEqual([
      `plan.binding.type_mismatch ${AT}/tiles/0/where/state`,
      `plan.summary.options ${AT}/groups/0/options/gone`,
    ]);
  });

  it('links tiles to the plan’s pages with literal context only', () => {
    const result = checkStorage((plan) => {
      summarize(plan, (view) => {
        tileOf(view, 0).link = {
          label: 'All',
          page: 'job-notes',
          context: { jobId: { context: 'jobId' } },
        };
        tileOf(view, 1).link = { label: 'Nowhere', page: 'nowhere' };
      });
    });
    expect(codes(result)).toEqual([
      `plan.summary.link_context ${AT}/tiles/0/link/context/jobId`,
      `plan.link.unknown_page ${AT}/tiles/1/link/page`,
    ]);
  });

  it('needs the list operation of the access class, like a list of the same records', () => {
    const host = storageHost((catalog) => {
      const classes = catalog.storage?.surfaces['custom.page']?.accessClasses;
      const job = classes?.['job-anchored'];
      if (job) job.operations = ['create', 'read', 'update'];
    });
    const result = checkStorage((plan) => summarize(plan), host);
    expect(codes(result)).toContain(`plan.access.operation ${AT}/kind`);
  });

  it('is refused by a catalog that does not offer summaries', () => {
    const host = storageHost((catalog) => {
      if (catalog.storage) {
        catalog.storage.viewKinds = catalog.storage.viewKinds.filter((kind) => kind !== 'summary');
      }
    });
    const result = checkStorage((plan) => summarize(plan), host);
    expect(codes(result)).toEqual([`plan.view.unsupported ${AT}/kind`]);
  });
});

function lowered() {
  const plan = storagePlan(STORAGE_HOST);
  summarize(plan);
  expect(
    checkPlan({ plan, catalog: STORAGE_HOST.catalog, contract: STORAGE_HOST.contract }).ok,
  ).toBe(true);
  return lowerPlan(plan, STORAGE_HOST.catalog);
}

function treeOf(text: string): UiTree {
  return parseDocument('ui-tree', new TextEncoder().encode(text));
}

describe('summary view lowering', () => {
  it('lowers into one aggregate query and a summary node', () => {
    const bundle = lowered();
    const text = bundle.files.find((file) => file.path === 'pages/job-notes.json')?.text ?? '';
    const tree = treeOf(text);
    expect(tree.data['glance']).toEqual({
      query: {
        collection: 'notes',
        where: { jobId: { bind: 'slot.jobId' } },
        aggregate: {
          open: { op: 'count', where: { state: 'open' } },
          cost: { op: 'sum', field: 'costCents' },
          minutes: { op: 'sum', field: 'minutes' },
          bystate: { op: 'count', groupBy: 'state', top: 4 },
        },
      },
    });
    expect(Reflect.get(tree.root, 'children')[0]).toEqual({
      type: 'stack',
      gap: 'md',
      children: [
        { type: 'text', value: 'At a glance', tone: 'strong' },
        {
          type: 'summary',
          source: 'glance',
          tiles: [
            {
              label: 'Open notes',
              link: { label: 'View open notes', page: 'open-notes' },
              measure: 'open',
            },
            { currency: 'USD', format: 'money', label: 'Cost', measure: 'cost' },
            { label: 'Minutes', measure: 'minutes' },
          ],
          groups: [
            {
              label: 'Notes by state',
              measure: 'bystate',
              options: { closed: 'Closed', open: 'Open' },
            },
          ],
        },
      ],
    });
  });

  it('lowers to the same bytes every time', () => {
    const [first, second] = [lowered(), lowered()];
    expect(second.files).toEqual(first.files);
    expect(second.manifestDigest).toBe(first.manifestDigest);
  });

  it('leaves the lowering of plans without summaries unchanged', () => {
    const plan = storagePlan(STORAGE_HOST);
    const before = lowerPlan(plan, STORAGE_HOST.catalog);
    summarize(plan);
    const after = lowerPlan(plan, STORAGE_HOST.catalog);
    for (const file of before.files) {
      if (['pages/job-notes.json', 'manifest.json', 'storage.json'].includes(file.path)) continue;
      expect(after.files.find((other) => other.path === file.path)?.text).toBe(file.text);
    }
  });
});

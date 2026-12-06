/* oxlint-disable unicorn/no-thenable -- UI tree `when` nodes have a `then` */
import { readFileSync } from 'node:fs';

import { digestJson, parseDocument, validateValue } from '@eachform/protocol';
import type {
  CapabilityCatalog,
  CollectionView,
  FeaturePlan,
  PlanComputation,
  PlanRecordCondition,
  UiTree,
} from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { checkResourceExpressions } from './check-expressions.ts';
import { checkPlan } from './check.ts';
import type { PlanCheck } from './check.ts';
import { lowerPlan } from './lower.ts';
import { storageHost, storagePlan } from './test-plans.ts';
import type { StorageHost } from './test-plans.ts';

// --- Computed values and conditions (ADR-0037): checks and lowering -----------------------------

function exprHost(edit: (catalog: CapabilityCatalog) => void = () => undefined): StorageHost {
  return storageHost((catalog) => {
    const storage = catalog.storage;
    if (storage) {
      storage.fieldTypes = [...storage.fieldTypes, 'date', 'dateTime', 'longText', 'money'];
      storage.expressions = ['conditions', 'computed'];
    }
    edit(catalog);
  });
}

const FIELDS = {
  reason: { type: 'string', kind: 'longText', maxLength: 2000 },
  quantity: { type: 'integer', minimum: 0 },
  unitPrice: { type: 'integer', kind: 'money', currency: 'USD' },
  fee: { type: 'integer', kind: 'money', currency: 'EUR' },
  due: { type: 'string', kind: 'date' },
} as const;

type Fields = CollectionView['fields'];

/**
 * The storage plan with quote fields on `notes`: the list (`job-notes` view 0), the create form
 * (view 1), the detail (`note-edit` view 0) and the edit form (view 1) get `fields` when given.
 */
function exprPlan(
  host: StorageHost,
  views: { list?: Fields; create?: Fields; detail?: Fields; edit?: Fields } = {},
): FeaturePlan {
  const plan = storagePlan(host);
  const notes = plan.collections?.['notes'];
  if (!notes) throw new Error('no notes');
  Object.assign(notes.record.properties, structuredClone(FIELDS));
  const set = (page: string, index: number, fields: Fields | undefined): void => {
    const view = plan.pages[page]?.views?.[index];
    if (fields === undefined) return;
    if (view === undefined || !('fields' in view)) {
      throw new Error('no view');
    }
    view.fields = fields;
  };
  set('job-notes', 0, views.list);
  set('job-notes', 1, views.create);
  set('note-edit', 0, views.detail);
  set('note-edit', 1, views.edit);
  return plan;
}

const run = (host: StorageHost, plan: FeaturePlan): PlanCheck =>
  checkPlan({ plan, catalog: host.catalog, contract: host.contract });

const codes = (result: PlanCheck): string[] =>
  result.diagnostics.map((d) => `${d.code} ${d.pointer}`);

function tree(host: StorageHost, plan: FeaturePlan, page: string): UiTree {
  const file = lowerPlan(plan, host.catalog).files.find((f) => f.path === `pages/${page}.json`);
  if (file === undefined) throw new Error(`no page ${page}`);
  return parseDocument('ui-tree', new TextEncoder().encode(file.text));
}

function nodes(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (typeof value !== 'object' || value === null) return [];
  return [value, ...Object.values(value).flatMap(nodes)];
}

/** A computed list entry from deliberately loose test input. */
const compute = (label: string, value: unknown): Fields[number] =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately loose test input
  ({ label, value: { compute: value } }) as Fields[number];

const REJECTED = { field: 'state', equals: 'closed' } as const;

const EDIT: Fields = [
  { field: 'title', label: 'Title' },
  { field: 'state', label: 'State', options: { open: 'Open', closed: 'Rejected' } },
  { field: 'reason', label: 'Reason', visibleWhen: REJECTED, requiredWhen: REJECTED },
  { field: 'quantity', label: 'Quantity' },
  { field: 'unitPrice', label: 'Unit price', requiredWhen: { field: 'quantity', greaterThan: 0 } },
  {
    label: 'Total',
    value: { compute: { multiply: [{ field: 'quantity' }, { field: 'unitPrice' }] } },
  },
];

describe('checkPlan with computed values and conditions', () => {
  it('accepts a conditional reason, a total, days open and an overdue badge', () => {
    const host = exprHost();
    const plan = exprPlan(host, {
      edit: EDIT,
      detail: [
        { label: 'Job', value: { field: 'jobId' } },
        {
          label: 'Days open',
          value: { compute: { daysBetween: [{ record: 'createdAt' }, { today: true }] } },
        },
        {
          label: 'Overdue',
          value: { const: 'Overdue' },
          display: 'badge',
          visibleWhen: {
            all: [
              { field: 'due', before: 'today' },
              { field: 'state', oneOf: ['open'] },
            ],
          },
        },
      ],
      list: [
        { label: 'Title', value: { field: 'title' } },
        {
          label: 'Value',
          value: {
            compute: {
              add: [
                { multiply: [{ field: 'quantity' }, { field: 'unitPrice' }] },
                { field: 'unitPrice' },
              ],
            },
          },
          visibleWhen: { field: 'quantity', isSet: true },
        },
      ],
    });
    expect(codes(run(host, plan))).toEqual([]);
  });

  it('refuses them when the catalog does not offer them', () => {
    const host = exprHost((catalog) => {
      if (catalog.storage) delete catalog.storage.expressions;
    });
    expect(codes(run(host, exprPlan(host, { edit: EDIT })))).toEqual([
      'plan.condition.unsupported /pages/note-edit/views/1/fields/2/visibleWhen',
      'plan.compute.unsupported /pages/note-edit/views/1/fields/5/value',
    ]);
  });

  it('refuses mismatched types, unknown fields and deep nesting', () => {
    const host = exprHost();
    const plan = exprPlan(host, {
      list: [
        compute('A', { add: [{ field: 'unitPrice' }, { field: 'fee' }] }),
        compute('B', { multiply: [{ field: 'unitPrice' }, { field: 'unitPrice' }] }),
        compute('C', { add: [{ field: 'unitPrice' }, { const: 5 }] }),
        compute('D', { daysBetween: [{ field: 'quantity' }, { today: true }] }),
        compute('E', { add: [{ field: 'title' }, { const: 1 }] }),
        compute('F', { add: [{ field: 'missing' }, { const: 1 }] }),
        compute('G', {
          add: [
            { add: [{ add: [{ add: [{ const: 1 }, { const: 1 }] }, { const: 1 }] }, { const: 1 }] },
            { const: 1 },
          ],
        }),
      ],
    });
    expect(codes(run(host, plan))).toEqual([
      'plan.compute.type /pages/job-notes/views/0/fields/0/value/compute/add',
      'plan.compute.type /pages/job-notes/views/0/fields/1/value/compute/multiply',
      'plan.compute.type /pages/job-notes/views/0/fields/2/value/compute/add',
      'plan.compute.type /pages/job-notes/views/0/fields/3/value/compute/daysBetween',
      'plan.compute.type /pages/job-notes/views/0/fields/4/value/compute/add',
      'plan.compute.field /pages/job-notes/views/0/fields/5/value/compute/add/0/field',
      'plan.compute.depth /pages/job-notes/views/0/fields/6/value/compute/add/0/add/0/add/0',
    ]);
  });

  it('refuses form computations over fields the form does not ask for', () => {
    const host = exprHost();
    const plan = exprPlan(host, {
      create: [
        { field: 'title', label: 'Title' },
        { field: 'state', label: 'State' },
        { label: 'Total', value: { compute: { multiply: [{ field: 'quantity' }, { const: 2 }] } } },
        {
          label: 'Age',
          value: { compute: { daysBetween: [{ record: 'createdAt' }, { today: true }] } },
        },
      ],
    });
    expect(codes(run(host, plan))).toEqual([
      'plan.compute.field /pages/job-notes/views/1/fields/2/value/compute/multiply/0/field',
      'plan.compute.field /pages/job-notes/views/1/fields/3/value/compute/daysBetween/0/record',
    ]);
  });

  it('refuses conditions that read below, themselves, unknown fields or wrong values', () => {
    const host = exprHost();
    const plan = exprPlan(host, {
      edit: [
        {
          field: 'title',
          label: 'Title',
          visibleWhen: { field: 'state', equals: 'open' },
          requiredWhen: { field: 'state', isSet: true },
        },
        { field: 'state', label: 'State' },
        { field: 'reason', label: 'Reason', visibleWhen: { field: 'reason', isSet: true } },
        {
          field: 'quantity',
          label: 'Quantity',
          visibleWhen: { field: 'state', equals: 'rejected' },
        },
        { field: 'due', label: 'Due', visibleWhen: { field: 'quantity', before: 'today' } },
        { field: 'unitPrice', label: 'Price', visibleWhen: { field: 'due', after: '2026-02-30' } },
        { field: 'body', label: 'Body', visibleWhen: { field: 'missing', equals: 1 } },
        { field: 'done', label: 'Done', requiredWhen: { field: 'state', equals: 'open' } },
        {
          field: 'priority',
          label: 'Priority',
          requiredWhen: { any: [{ all: [{ any: [{ field: 'state', isSet: true }] }] }] },
        },
      ],
    });
    expect(codes(run(host, plan))).toEqual([
      'plan.condition.order /pages/note-edit/views/1/fields/0/visibleWhen/field',
      'plan.condition.required /pages/note-edit/views/1/fields/0/requiredWhen',
      'plan.condition.self /pages/note-edit/views/1/fields/2/visibleWhen/field',
      'plan.condition.value /pages/note-edit/views/1/fields/3/visibleWhen/equals',
      'plan.condition.operator /pages/note-edit/views/1/fields/4/visibleWhen/before',
      'plan.condition.value /pages/note-edit/views/1/fields/5/visibleWhen/after',
      'plan.condition.field /pages/note-edit/views/1/fields/6/visibleWhen/field',
      'plan.condition.depth /pages/note-edit/views/1/fields/8/requiredWhen/any/0/all/0/any',
    ]);
  });

  it('refuses computed values and conditions over host resources', () => {
    const reported: string[] = [];
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only `report` is read
    const ctx = { report: (code: string, at: string) => reported.push(`${code} ${at}`) } as never;
    checkResourceExpressions(
      ctx,
      [
        { label: 'Total', value: { compute: { add: [{ const: 1 }, { const: 2 }] } } },
        { label: 'Name', value: { field: 'name' }, visibleWhen: { field: 'name', isSet: true } },
      ],
      '/pages/p/view',
    );
    expect(reported).toEqual([
      'plan.compute.view /pages/p/view/fields/0/value',
      'plan.condition.view /pages/p/view/fields/1/visibleWhen',
    ]);
  });

  it('checks and lowers the protocol fixture plan', () => {
    const url = new URL(
      '../../../../protocol/fixtures/valid/feature-plan/conditions-computed.json',
      import.meta.url,
    );
    const fixture: FeaturePlan = JSON.parse(readFileSync(url, 'utf8'));
    const host = exprHost();
    fixture.pins = { catalog: host.catalogDigest, contract: host.contractDigest };
    fixture.permissions = ['jobs.read'];
    const result = run(host, fixture);
    expect(codes(result)).toEqual([]);
    const lowered = tree(host, fixture, 'quote');
    expect(() => validateValue('ui-tree', lowered)).not.toThrow();
  });
});

describe('lowering computed values and conditions', () => {
  const host = exprHost();
  const plan = exprPlan(host, {
    edit: EDIT,
    detail: [
      {
        label: 'Days open',
        value: { compute: { daysBetween: [{ record: 'createdAt' }, { today: true }] } },
      },
      {
        label: 'Overdue',
        value: { const: 'Overdue' },
        display: 'badge',
        visibleWhen: { field: 'due', before: 'today' },
      },
      {
        label: 'Reason',
        value: { field: 'reason' },
        visibleWhen: { field: 'reason', isSet: true },
      },
    ],
  });

  it('wraps a conditional control, requires it and computes the total in the form', () => {
    const form = nodes(tree(host, plan, 'note-edit').root).find(
      (node) => Reflect.get(Object(node), 'type') === 'form',
    );
    expect(form).toMatchObject({
      children: [
        { type: 'input', name: 'title' },
        { type: 'select', name: 'state' },
        {
          type: 'when',
          test: { eq: [{ bind: 'form.state' }, 'closed'] },
          then: {
            type: 'textArea',
            name: 'reason',
            requiredWhen: { eq: [{ bind: 'form.state' }, 'closed'] },
          },
        },
        { type: 'input', name: 'quantity' },
        {
          type: 'moneyInput',
          name: 'unitPrice',
          requiredWhen: { gt: [{ bind: 'form.quantity' }, 0] },
        },
        {
          type: 'keyValue',
          items: [
            {
              label: 'Total',
              value: { round: { mul: [{ bind: 'form.quantity' }, { bind: 'form.unitPrice' }] } },
              format: { kind: 'money', currency: 'USD' },
            },
          ],
        },
      ],
    });
  });

  it('computes days open, and shows a badge and a row only when their conditions hold', () => {
    const all = nodes(tree(host, plan, 'note-edit').root);
    expect(all).toContainEqual({
      label: 'Days open',
      value: { days: [{ bind: 'data.shown.createdAt' }, { bind: 'now.today' }] },
    });
    expect(all).toContainEqual({
      label: 'Reason',
      value: { bind: 'data.shown.body.reason' },
      format: { kind: 'longText' },
      when: {
        all: [
          { ne: [{ bind: 'data.shown.body.reason' }, null] },
          { ne: [{ bind: 'data.shown.body.reason' }, ''] },
        ],
      },
    });
    expect(all).toContainEqual({
      type: 'when',
      test: { gt: [{ days: [{ bind: 'data.shown.body.due' }, { bind: 'now.today' }] }, 0] },
      then: {
        type: 'stack',
        gap: 'sm',
        children: [
          { type: 'text', value: 'Overdue', tone: 'muted' },
          { type: 'badge', value: 'Overdue' },
        ],
      },
    });
  });

  it('lowers list rows over item.body', () => {
    const listed = exprPlan(host, {
      list: [
        { label: 'Title', value: { field: 'title' } },
        {
          label: 'Value',
          value: { compute: { subtract: [{ field: 'quantity' }, { const: 1 }] } },
          visibleWhen: { field: 'state', oneOf: ['open', 'closed'] },
        },
      ],
    });
    expect(nodes(tree(host, listed, 'job-notes').root)).toContainEqual({
      label: 'Value',
      value: { sub: [{ bind: 'item.body.quantity' }, 1] },
      when: {
        any: [
          { eq: [{ bind: 'item.body.state' }, 'open'] },
          { eq: [{ bind: 'item.body.state' }, 'closed'] },
        ],
      },
    });
  });

  it('stays within the tree limits at the deepest nesting the checker allows', () => {
    const deepest: PlanRecordCondition = {
      all: [
        {
          any: [
            { field: 'reason', isSet: true },
            { field: 'due', before: 'today' },
          ],
        },
        { field: 'state', oneOf: ['open', 'closed'] },
      ],
    };
    const total: PlanComputation = {
      multiply: [
        {
          add: [
            { multiply: [{ field: 'quantity' }, { field: 'unitPrice' }] },
            { field: 'unitPrice' },
          ],
        },
        { const: 2 },
      ],
    };
    const deep = exprPlan(host, {
      create: [
        { field: 'title', label: 'Title' },
        { field: 'state', label: 'State' },
        { field: 'reason', label: 'Reason' },
        { field: 'due', label: 'Due' },
        { field: 'quantity', label: 'Quantity' },
        { field: 'unitPrice', label: 'Unit price', visibleWhen: deepest, requiredWhen: deepest },
        { label: 'Total', value: { compute: total }, visibleWhen: deepest },
      ],
      list: [{ label: 'Total', value: { compute: total }, visibleWhen: deepest }],
    });
    expect(codes(run(host, deep))).toEqual([]);
    // Lowering validates every tree, limits included.
    expect(() => lowerPlan(deep, host.catalog)).not.toThrow();
  });

  it('is deterministic, and leaves plans without them as they were', () => {
    expect(digestJson(lowerPlan(plan, host.catalog))).toBe(
      digestJson(lowerPlan(structuredClone(plan), host.catalog)),
    );
    const plain = storagePlan(host);
    const before = lowerPlan(plain, storageHost().catalog);
    const after = lowerPlan(plain, host.catalog);
    expect(after.files).toEqual(before.files);
    const json = JSON.stringify(after.files);
    for (const word of ['requiredWhen', 'now.today', 'form.', '"when"', 'round']) {
      expect(json).not.toContain(word);
    }
  });
});

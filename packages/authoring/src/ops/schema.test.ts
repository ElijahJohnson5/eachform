import type { FeaturePlan } from '@eachform/protocol';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

import { plans } from '../test-fixtures.ts';
import { OP_MEMBERS } from './members.ts';
import { parsePlanOps } from './parse.ts';
import { planOpsSchema } from './schema.ts';
import { PLAN_OP_KINDS } from './types.ts';
import type { PlanOp } from './types.ts';

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a reference plan (checked in reference-plans.test.ts)
const equipment = plans[0] as FeaturePlan;

/** One valid operation of every kind (shapes only; whether they apply is not the point here). */
const VALID: readonly PlanOp[] = [
  { op: 'setFeatureInfo', description: null, version: '1.2.0' },
  { op: 'setPermissions', permissions: ['jobs.read'] },
  {
    op: 'addCollection',
    collection: 'inspections',
    definition: {
      access: 'job-anchored',
      anchor: { field: 'jobId', entity: 'job' },
      record: {
        type: 'object',
        additionalProperties: false,
        properties: { jobId: { type: 'string' } },
      },
      indexes: ['jobId'],
      maxRecordBytes: 1024,
      maxRecordsPerTenant: 100,
    },
  },
  { op: 'removeCollection', collection: 'inspections' },
  {
    op: 'addField',
    collection: 'equipment',
    field: 'tag',
    label: 'Tag',
    schema: { type: 'string', enum: ['a', 'b'] },
    required: false,
    showIn: [{ page: 'job-equipment', view: 'items' }],
  },
  { op: 'removeField', collection: 'equipment', field: 'tag' },
  {
    op: 'setFieldLabel',
    collection: 'equipment',
    field: 'serial',
    label: 'Serial',
    in: { page: 'equipment', view: 'view' },
  },
  { op: 'setFieldRequired', collection: 'equipment', field: 'notes', required: true },
  {
    op: 'addEnumValue',
    collection: 'equipment',
    field: 'status',
    value: 'lost',
    label: 'Lost',
    before: 'ok',
  },
  { op: 'removeEnumValue', collection: 'equipment', field: 'status', value: 'lost' },
  { op: 'setIndexes', collection: 'equipment', indexes: ['jobId'] },
  {
    op: 'addPage',
    page: 'more',
    definition: {
      surface: 'custom.page',
      slug: 'more',
      title: 'More',
      view: {
        kind: 'list',
        collection: 'equipment',
        fields: [{ label: 'Name', value: { field: 'name' } }],
      },
    },
  },
  { op: 'removePage', page: 'more' },
  { op: 'setPageTitle', page: 'equipment', title: 'Equipment' },
  { op: 'setAudience', page: 'equipment', roles: ['admin'] },
  { op: 'setNavigation', page: 'equipment', navigation: null },
  {
    op: 'addView',
    page: 'equipment',
    view: {
      id: 'two',
      kind: 'detail',
      collection: 'equipment',
      record: { context: 'recordId' },
      fields: [{ label: 'Name', value: { field: 'name' } }],
    },
    before: 'view',
  },
  { op: 'removeView', page: 'equipment', view: 'two' },
  {
    op: 'setViewFields',
    page: 'job-equipment',
    view: 'add',
    fields: [{ field: 'name', label: 'Name', options: { a: 'A' } }],
  },
  {
    op: 'setViewFilter',
    page: 'job-equipment',
    view: 'items',
    where: { jobId: { context: 'jobId' } },
    limit: null,
  },
  {
    op: 'setAfterSave',
    page: 'job-equipment',
    view: 'add',
    afterSave: { message: 'Added {name}' },
  },
  {
    op: 'addLink',
    page: 'equipment',
    view: 'view',
    link: { label: 'Go', page: 'equipment-edit' },
    before: 'job-equipment',
  },
  { op: 'removeLink', page: 'equipment', view: 'view', to: 'job-equipment' },
  {
    op: 'addActionStep',
    page: 'issue-status',
    view: 'resolve',
    step: { id: 'move', transition: { field: 'status', from: ['open'], to: 'resolved' } },
  },
  {
    op: 'bindStepInput',
    page: 'issue-status',
    view: 'resolve',
    step: 'note',
    input: 'text',
    binding: { input: 'note' },
  },
  { op: 'removeActionStep', page: 'issue-status', view: 'resolve', step: 'move' },
  {
    op: 'setSummaryTiles',
    page: 'issues',
    view: 'glance',
    tiles: [
      { id: 'open', label: 'Open', op: 'count', where: { status: { const: 'open' } } },
      {
        id: 'cost',
        label: 'Cost',
        op: 'sum',
        field: 'costCents',
        format: 'money',
        currency: 'USD',
      },
    ],
  },
  {
    op: 'setSummaryGroups',
    page: 'issues',
    view: 'glance',
    groups: [{ id: 'bystatus', label: 'By status', op: 'count', by: 'status', top: 4 }],
  },
  {
    op: 'setBoard',
    page: 'issues',
    view: 'flow',
    groupBy: 'status',
    options: { open: 'Open', resolved: 'Done' },
    moves: [{ from: ['open'], to: 'resolved' }],
    columnLimit: 8,
  },
  {
    op: 'replaceRegion',
    region: 'job.details.main',
    definition: {
      layout: [{ cells: [{ block: 'jobChecklist' }, { view: 'equipment' }] }],
      views: [
        {
          id: 'equipment',
          kind: 'list',
          collection: 'equipment',
          fields: [{ label: 'Name', value: { field: 'name' } }],
        },
      ],
    },
  },
  {
    op: 'arrangeMenu',
    menu: 'app.navigation',
    profile: {
      items: [
        { page: 'equipment', label: 'Gear' },
        { group: 'Tools', items: [{ entry: 'customers' }, { entry: 'team' }] },
      ],
      hidden: [{ page: 'scheduled-jobs' }],
    },
  },
  {
    op: 'setFieldCondition',
    page: 'issues',
    view: 'edit',
    field: 'resolution',
    rule: 'visibleWhen',
    condition: { field: 'status', oneOf: ['resolved', 'closed'] },
  },
  {
    op: 'addComputedField',
    page: 'issues',
    view: 'shown',
    label: 'Days open',
    compute: { daysBetween: [{ record: 'createdAt' }, { today: true }] },
    before: 'status',
  },
  { op: 'removeComputedField', page: 'issues', view: 'shown', label: 'Days open' },
  { op: 'replacePlan', plan: equipment },
];

/** Invalid variants of an operation: each required member missing, an extra member, a wrong value. */
function invalidVariants(op: PlanOp): unknown[] {
  const members = OP_MEMBERS[op.op];
  const variants: unknown[] = [
    { ...op, extra: true },
    { ...op, op: 'nothing' },
  ];
  for (const [name, spec] of Object.entries(members)) {
    if (spec.optional !== true) {
      variants.push(Object.fromEntries(Object.entries(op).filter(([key]) => key !== name)));
    }
    variants.push({ ...op, [name]: { wrong: true } });
    if (spec.nullable !== true) variants.push({ ...op, [name]: null });
  }
  return variants;
}

describe('planOpsSchema', () => {
  const validate = new Ajv2020({ strict: false, allErrors: true }).compile(planOpsSchema().schema);

  it('covers every operation kind', () => {
    expect(new Set(VALID.map((op) => op.op))).toEqual(new Set(PLAN_OP_KINDS));
    const defs = Object.keys(Reflect.get(planOpsSchema().schema, '$defs') ?? {});
    for (const kind of PLAN_OP_KINDS) expect(defs).toContain(`op.${kind}`);
  });

  it.each(VALID.map((op) => [op.op, op] as const))(
    'accepts a valid %s like the parser',
    (_kind, op) => {
      const value = { opsVersion: 1, ops: [op] };
      expect({ schema: validate(value), errors: validate.errors ?? null }).toEqual({
        schema: true,
        errors: null,
      });
      expect(parsePlanOps(value).ok).toBe(true);
    },
  );

  it.each(VALID.map((op) => [op.op, op] as const))(
    'refuses invalid %s variants like the parser',
    (_kind, op) => {
      for (const variant of invalidVariants(op)) {
        const value = { opsVersion: 1, ops: [variant] };
        expect({ variant, schema: validate(value), parser: parsePlanOps(value).ok }).toEqual({
          variant,
          schema: false,
          parser: false,
        });
      }
    },
  );

  it('has a stable digest', () => {
    expect(planOpsSchema().digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(planOpsSchema()).toBe(planOpsSchema());
  });
});

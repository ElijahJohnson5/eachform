import { canonicalize, digestJson } from '@eachform/protocol';
import type { FeaturePlan } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { entriesOf } from './access.ts';
import { applyOps } from './apply.ts';
import { invertOps } from './invert.ts';
import { normalizePlan } from './normalize.ts';
import { changeNoun } from './rebase.ts';
import { catalog, contract, equipment, issues } from './test-support.ts';
import type { AddFieldOp, ApplyResult, PlanOp } from './types.ts';

// --- Computed values and conditions (ADR-0037) in plan operations -------------------------------

/** The reference catalog with `storage.expressions` as given (pins follow it). */
function host(expressions: readonly ('conditions' | 'computed')[] | undefined): {
  readonly catalog: unknown;
  readonly pin: (plan: FeaturePlan) => FeaturePlan;
} {
  const edited: unknown = structuredClone(catalog);
  const storage: unknown = Reflect.get(Object(edited), 'storage');
  if (expressions === undefined) Reflect.deleteProperty(Object(storage), 'expressions');
  else Reflect.set(Object(storage), 'expressions', [...expressions]);
  const pins = { catalog: digestJson(edited), contract: digestJson(contract) };
  return { catalog: edited, pin: (plan) => ({ ...structuredClone(plan), pins }) };
}

const HOST = host(['conditions', 'computed']);
const EMPTY = { kind: 'summary', collection: 'equipment' } as const;
const base = HOST.pin(equipment);

const run = (plan: FeaturePlan, ops: readonly PlanOp[], on = HOST): ApplyResult =>
  applyOps(plan, ops, { catalog: on.catalog, contract, published: base });

const lines = (result: ApplyResult): string[] => result.changelog.map((line) => line.text);
const errors = (result: ApplyResult): string[] =>
  result.problems
    .filter((problem) => problem.severity === 'error')
    .map((problem) => `${problem.op ?? '-'} ${problem.code}`);

/** Applies `ops` and their inverse: both pass, and the inverse restores `plan`. */
function roundTrip(plan: FeaturePlan, ops: readonly PlanOp[]): ApplyResult {
  const forward = run(plan, ops);
  expect(errors(forward)).toEqual([]);
  const back = run(forward.plan, invertOps(plan, ops));
  expect(errors(back)).toEqual([]);
  expect(canonicalize(back.plan)).toBe(canonicalize(normalizePlan(plan)));
  return forward;
}

const edit = { page: 'equipment-edit', view: 'item' } as const;
const outOfService = { field: 'status', equals: 'out_of_service' } as const;

const money = (field: string, label: string, schema: AddFieldOp['schema']): AddFieldOp => ({
  op: 'addField',
  collection: 'equipment',
  field,
  label,
  schema,
  showIn: [{ page: 'job-equipment', view: 'add' }, edit],
});
const quantity = money('quantity', 'Quantity', { type: 'integer', minimum: 0 });
const unitPrice = money('unitPrice', 'Unit price', {
  type: 'integer',
  kind: 'money',
  currency: 'USD',
});

describe('setFieldCondition', () => {
  it('shows and requires a field depending on another, in labels, and undoes it', () => {
    const forward = roundTrip(base, [
      {
        op: 'setFieldCondition',
        ...edit,
        field: 'notes',
        rule: 'visibleWhen',
        condition: outOfService,
      },
      {
        op: 'setFieldCondition',
        ...edit,
        field: 'notes',
        rule: 'requiredWhen',
        condition: outOfService,
      },
    ]);
    expect(lines(forward)).toEqual([
      '“Notes” now shows only when Status is Out of service',
      '“Notes” is now required when Status is Out of service',
    ]);
    const notes = entriesOf(forward.plan.pages['equipment-edit']?.views?.[0] ?? EMPTY).at(-1);
    expect(notes).toMatchObject({ visibleWhen: outOfService, requiredWhen: outOfService });
    const cleared = roundTrip(forward.plan, [
      { op: 'setFieldCondition', ...edit, field: 'notes', rule: 'visibleWhen', condition: null },
      { op: 'setFieldCondition', ...edit, field: 'notes', rule: 'requiredWhen', condition: null },
    ]);
    expect(lines(cleared)).toEqual(['“Notes” always shows again', '“Notes” is no longer required']);
  });

  it('reads groups and dates in plain words', () => {
    const forward = roundTrip(base, [
      {
        op: 'setFieldCondition',
        page: 'job-equipment',
        view: 'items',
        field: 'notes',
        rule: 'visibleWhen',
        condition: {
          any: [
            { field: 'status', oneOf: ['needs_attention', 'out_of_service'] },
            { field: 'serial', isSet: false },
          ],
        },
      },
    ]);
    expect(lines(forward)).toEqual([
      '“Notes” now shows only when Status is Needs attention or Out of service or Serial is empty',
    ]);
  });

  it('refuses an entry named twice or not at all, a field below, and an older host', () => {
    const both = run(base, [
      {
        op: 'setFieldCondition',
        ...edit,
        field: 'notes',
        label: 'Notes',
        rule: 'visibleWhen',
        condition: outOfService,
      },
    ]);
    expect(errors(both)).toEqual(['0 ops.condition.target']);
    const missing = run(base, [
      {
        op: 'setFieldCondition',
        ...edit,
        field: 'jobId',
        rule: 'visibleWhen',
        condition: outOfService,
      },
    ]);
    expect(errors(missing)).toEqual(['0 ops.missing.field']);
    const below = run(base, [
      {
        op: 'setFieldCondition',
        ...edit,
        field: 'status',
        rule: 'visibleWhen',
        condition: { field: 'notes', isSet: true },
      },
    ]);
    expect(errors(below)).toEqual(['0 plan.condition.order']);
    const older = host(undefined);
    const refused = run(
      older.pin(equipment),
      [
        {
          op: 'setFieldCondition',
          ...edit,
          field: 'notes',
          rule: 'visibleWhen',
          condition: outOfService,
        },
      ],
      older,
    );
    expect(errors(refused)).toEqual(['0 plan.condition.unsupported']);
  });
});

/** A computed list value from `name` plus one (text is no number). */
const addToName = (label: string, before?: string): PlanOp => ({
  op: 'addComputedField',
  page: 'job-equipment',
  view: 'items',
  label,
  compute: { add: [{ field: 'name' }, { const: 1 }] },
  ...(before === undefined ? {} : { before }),
});

describe('addComputedField and removeComputedField', () => {
  it('adds a money total to a form and days open to a list, in words, and undoes them', () => {
    const forward = roundTrip(base, [
      quantity,
      unitPrice,
      {
        op: 'addComputedField',
        page: 'job-equipment',
        view: 'add',
        label: 'Total',
        compute: { multiply: [{ field: 'quantity' }, { field: 'unitPrice' }] },
      },
      {
        op: 'addComputedField',
        page: 'job-equipment',
        view: 'items',
        label: 'Days open',
        compute: { daysBetween: [{ record: 'createdAt' }, { today: true }] },
        before: 'notes',
      },
    ]);
    expect(lines(forward).slice(2)).toEqual([
      'Added “Total” to Add equipment: Quantity × Unit price',
      'Added “Days open” to Equipment on this job: it counts the days since the record was created',
    ]);
    const items = entriesOf(forward.plan.pages['job-equipment']?.views?.[0] ?? EMPTY) ?? [];
    expect(items.map((entry) => entry.label)).toEqual([
      'Name',
      'Serial',
      'Status',
      'Days open',
      'Notes',
    ]);
  });

  it('removes a computed value and puts it back with its condition on undo', () => {
    const shown = run(base, [
      {
        op: 'addComputedField',
        page: 'job-equipment',
        view: 'items',
        label: 'Days open',
        compute: { daysBetween: [{ record: 'createdAt' }, { today: true }] },
        before: 'serial',
      },
      {
        op: 'setFieldCondition',
        page: 'job-equipment',
        view: 'items',
        label: 'Days open',
        rule: 'visibleWhen',
        condition: outOfService,
      },
    ]);
    expect(lines(shown)).toEqual([
      'Added “Days open” to Equipment on this job: it counts the days since the record was created',
      '“Days open” now shows only when Status is Out of service',
    ]);
    const removed = roundTrip(shown.plan, [
      { op: 'removeComputedField', page: 'job-equipment', view: 'items', label: 'Days open' },
    ]);
    expect(lines(removed)).toEqual(['Removed “Days open” from Equipment on this job']);
  });

  it('refuses a label in use, a missing successor, a type mismatch and an unknown value', () => {
    expect(errors(run(base, [addToName('Serial')]))).toEqual(['0 ops.exists.field']);
    expect(errors(run(base, [addToName('Total', 'nowhere')]))).toEqual(['0 ops.missing.field']);
    expect(errors(run(base, [addToName('Total')]))).toEqual(['0 plan.compute.type']);
    const gone = run(base, [
      { op: 'removeComputedField', page: 'job-equipment', view: 'items', label: 'Serial' },
    ]);
    expect(errors(gone)).toEqual(['0 ops.missing.field']);
  });

  it('names its change for rebase conflicts', () => {
    expect(
      changeNoun(
        { op: 'setFieldCondition', ...edit, field: 'notes', rule: 'requiredWhen', condition: null },
        issues,
      ),
    ).toBe('change to when “Notes” is required');
    expect(
      changeNoun(
        { op: 'removeComputedField', page: 'job-equipment', view: 'items', label: 'Total' },
        equipment,
      ),
    ).toBe('removal of “Total”');
  });
});

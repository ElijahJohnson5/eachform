import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { entriesOf } from './ops/access.ts';
import { equipment } from './ops/test-support.ts';
import { outlineOf } from './outline.ts';
import { changesOf } from './review.ts';
import { catalog } from './test-fixtures.ts';

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reference app's checked catalog
const host = catalog as CapabilityCatalog;

const OUT = { field: 'status', equals: 'out_of_service' } as const;

/** Equipment with a conditional Notes in its edit form and Days open in its list. */
function withRules(): FeaturePlan {
  const plan = structuredClone(equipment);
  const form = plan.pages['equipment-edit']?.views?.[0];
  const list = plan.pages['job-equipment']?.views?.[0];
  if (form === undefined || list === undefined || form.kind === 'summary') throw new Error('views');
  if (list.kind === 'summary') throw new Error('views');
  const notes = form.fields.at(-1);
  if (notes === undefined || !('field' in notes)) throw new Error('no notes');
  notes.visibleWhen = OUT;
  notes.requiredWhen = OUT;
  list.fields.push({
    label: 'Days open',
    value: { compute: { daysBetween: [{ record: 'createdAt' }, { today: true }] } },
  });
  return plan;
}

function viewOf(plan: FeaturePlan, page: string, id: string) {
  const found = outlineOf(plan, host, equipment)
    .pages.find((item) => item.id === page)
    ?.views.find((v) => v.id === id);
  if (!found) throw new Error(`no view ${page}/${id}`);
  return found;
}

describe('edit-mode outline: computed values and conditions (ADR-0037)', () => {
  it('shows each entry’s conditions and computed value with how they read', () => {
    const plan = withRules();
    const notes = viewOf(plan, 'equipment-edit', 'item').fields.find((f) => f.field === 'notes');
    expect(notes).toMatchObject({
      kind: 'control',
      visibleWhen: { condition: OUT, text: 'Shows only when Status is Out of service' },
      requiredWhen: { condition: OUT, text: 'Required when Status is Out of service' },
    });
    const days = viewOf(plan, 'job-equipment', 'items').fields.at(-1);
    expect(days).toMatchObject({
      key: 'computed:Days open',
      kind: 'computed',
      field: null,
      computed: { text: 'the days since the record was created' },
    });
  });

  it('lists what conditions may read: a form’s controls in order, else the record', () => {
    const form = viewOf(equipment, 'equipment-edit', 'item').conditionFields;
    expect(form.map((field) => field.field)).toEqual(['name', 'serial', 'status', 'notes']);
    expect(form.find((field) => field.field === 'status')).toMatchObject({
      type: 'choice',
      comparators: ['equals', 'notEquals', 'oneOf', 'isSet'],
      computable: false,
      choices: [
        { value: 'ok', label: 'OK' },
        { value: 'needs_attention', label: 'Needs attention' },
        { value: 'out_of_service', label: 'Out of service' },
      ],
    });
    const list = viewOf(equipment, 'job-equipment', 'items').conditionFields;
    expect(list.map((field) => field.field)).toEqual(['name', 'serial', 'status', 'notes']);
    expect(viewOf(equipment, 'equipment', 'view').conditionFields).toEqual([]);
  });

  it('reviews a change of conditions as plain sentences', () => {
    const plan = withRules();
    const rules = changesOf(equipment, plan).filter((change) => change.kind === 'page_rules');
    expect(rules).toEqual([
      {
        kind: 'page_rules',
        subject: 'equipment-edit',
        before: [],
        after: [
          '“Notes” shows only when Status is Out of service',
          '“Notes” is required when Status is Out of service',
        ],
      },
      {
        kind: 'page_rules',
        subject: 'job-equipment',
        before: [],
        after: ['“Days open” counts the days since the record was created'],
      },
    ]);
    // Only the condition changed on the edit page: no layout change besides.
    const edit = changesOf(equipment, plan).filter((c) => c.subject === 'equipment-edit');
    expect(edit.map((change) => change.kind)).toEqual(['page_rules']);
    expect(entriesOf(plan.pages['job-equipment']?.views?.[0] ?? EMPTY).length).toBe(5);
  });
});

const EMPTY = { kind: 'summary', collection: 'equipment' } as const;

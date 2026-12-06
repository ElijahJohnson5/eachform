import type { CapabilityCatalog } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { equipment } from './ops/test-support.ts';
import { outlineOf } from './outline.ts';
import { catalog } from './test-fixtures.ts';

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reference app's checked catalog
const host = catalog as CapabilityCatalog;

function view(page: string, id: string) {
  const outline = outlineOf(equipment, host, equipment);
  const found = outline.pages.find((item) => item.id === page)?.views.find((v) => v.id === id);
  if (!found) throw new Error(`no view ${page}/${id}`);
  return found;
}

describe('edit-mode outline: field kinds (ADR-0035)', () => {
  it('names the field types and the entities references may name', () => {
    const outline = outlineOf(equipment, host, equipment);
    expect(outline.fieldTypes).toEqual(expect.arrayContaining(['date', 'money', 'reference']));
    expect(outline.references).toEqual([
      { entity: 'job', label: 'Job' },
      { entity: 'user', label: 'Person' },
    ]);
  });

  it('gives a choice field its choices as they read, on every view that shows it', () => {
    const status = (page: string, id: string) =>
      view(page, id).fields.find((field) => field.field === 'status')?.choices;
    const choices = [
      { value: 'ok', label: 'OK' },
      { value: 'needs_attention', label: 'Needs attention' },
      { value: 'out_of_service', label: 'Out of service' },
    ];
    expect(status('job-equipment', 'add')).toEqual(choices);
    expect(status('job-equipment', 'items')).toEqual(choices);
    expect(view('job-equipment', 'items').fields.find((f) => f.field === 'name')?.choices).toBe(
      undefined,
    );
  });

  it('shows a hidden choice field again with its choices as they read', () => {
    const plan = structuredClone(equipment);
    const items = plan.pages['job-equipment']?.views?.find((v) => v.id === 'items');
    if (items === undefined || !('fields' in items)) throw new Error('no items view');
    const at = items.fields.findIndex(
      (entry) => 'value' in entry && 'field' in entry.value && entry.value.field === 'status',
    );
    items.fields.splice(at, 1);
    const outline = outlineOf(plan, host, plan);
    const list = outline.pages
      .find((p) => p.id === 'job-equipment')
      ?.views.find((v) => v.id === 'items');
    expect(list?.hidden.find((field) => field.field === 'status')?.entry).toEqual({
      label: 'Status',
      value: { field: 'status' },
      options: { ok: 'OK', needs_attention: 'Needs attention', out_of_service: 'Out of service' },
    });
  });

  it('gives a list of records its filter, its order and what it may be sorted by', () => {
    const order = view('job-equipment', 'items').order;
    expect(order?.where).toEqual({ jobId: { context: 'jobId' } });
    expect(order?.sort).toBe(null);
    expect(order?.fields.find((field) => field.field === 'status')).toEqual({
      field: 'status',
      label: 'Status',
      asc: 'in the order of its choices',
      desc: 'in reverse order of its choices',
    });
    // The anchor is never offered, and forms have no order.
    expect(order?.fields.some((field) => field.field === 'jobId')).toBe(false);
    expect(view('job-equipment', 'add').order).toBe(undefined);
  });
});

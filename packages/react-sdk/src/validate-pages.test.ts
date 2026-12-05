// Slice 4 (ADR-0016) UI tree constructs in the browser validator: `link` nodes, record `query`
// sources with their `{ items, truncated }` panel data, and forms with `createRecord`.
import { describe, expect, it } from 'vitest';

import { DIAGNOSTIC_ID, asRecord, treeWith } from './test-fixtures.ts';
import { validatePanel, validateTree } from './validate.ts';

const QUERY = {
  query: { collection: 'equipment', where: { jobId: { bind: 'slot.jobId' } }, limit: 50 },
};

const LIST = {
  type: 'list',
  items: { bind: 'data.equipment.items' },
  item: {
    type: 'stack',
    children: [
      { type: 'text', value: { bind: 'item.body.name' } },
      {
        type: 'link',
        label: 'Edit',
        page: 'equipment-edit',
        context: { recordId: { bind: 'item.id' } },
      },
    ],
  },
};

const CREATE_FORM = {
  type: 'form',
  id: 'add',
  submit: { createRecord: { collection: 'equipment', set: { jobId: { bind: 'slot.jobId' } } } },
  children: [{ type: 'input', name: 'name', label: 'Name', inputType: 'text', maxLength: 120 }],
  submitLabel: 'Add equipment',
};

function pageTree(): Record<string, unknown> {
  return treeWith({ type: 'stack', children: [LIST, CREATE_FORM] }, { equipment: QUERY });
}

function pagePanel(data: unknown): Record<string, unknown> {
  return {
    feature: 'equipment-management',
    panelId: 'job-equipment',
    diagnosticId: DIAGNOSTIC_ID,
    tree: pageTree(),
    data: { equipment: data },
  };
}

const ROW = asRecord({ id: 'r1', version: 1, name: 'Inverter', jobId: 'job_1' });

describe('link nodes', () => {
  it('are accepted at the top level and in list items', () => {
    expect(validateTree(pageTree()).ok).toBe(true);
    const top = treeWith({ type: 'link', label: 'All equipment', page: 'equipment' });
    expect(validateTree(top)).toMatchObject({ ok: true });
  });

  it.each([
    ['a slug with a slash', { type: 'link', label: 'x', page: 'a/b' }, 'bad_string'],
    ['an upper-case slug', { type: 'link', label: 'x', page: 'Edit' }, 'bad_string'],
    ['no page', { type: 'link', label: 'x' }, 'missing_field'],
    ['an unknown member', { type: 'link', label: 'x', page: 'a', href: '/x' }, 'unknown_key'],
    [
      'item.* outside a list item',
      { type: 'link', label: 'x', page: 'a', context: { id: { bind: 'item.id' } } },
      'bad_scope',
    ],
    [
      'more than 8 context entries',
      {
        type: 'link',
        label: 'x',
        page: 'a',
        context: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, 'v'])),
      },
      'too_many_items',
    ],
    [
      'an undeclared data key',
      { type: 'link', label: 'x', page: 'a', context: { id: { bind: 'data.nope.id' } } },
      'undeclared_data',
    ],
  ])('refuses %s', (_name, root, code) => {
    expect(validateTree(treeWith(root))).toMatchObject({ ok: false, code });
  });
});

describe('record queries', () => {
  it('accept equality on two fields, literals and slot bindings, and no limit', () => {
    const tree = treeWith(
      { type: 'text', value: 'x' },
      {
        open: { query: { collection: 'equipment', where: { status: 'ok', jobId: 'job_1' } } },
        all: { query: { collection: 'equipment' } },
      },
    );
    expect(validateTree(tree).ok).toBe(true);
  });

  it.each([
    ['three where fields', { collection: 'e', where: { a: 1, b: 2, c: 3 } }, 'too_many_items'],
    ['limit 0', { collection: 'e', limit: 0 }, 'bad_number'],
    ['limit 51', { collection: 'e', limit: 51 }, 'bad_number'],
    ['a data binding', { collection: 'e', where: { a: { bind: 'data.x.y' } } }, 'bad_bind'],
    ['an unknown member', { collection: 'e', sortBy: 'name' }, 'unknown_key'],
    ['an orderBy that is not an object', { collection: 'e', orderBy: 'name' }, 'bad_type'],
    [
      'an orderBy direction',
      { collection: 'e', orderBy: { field: 'a', direction: 'up' } },
      'bad_enum',
    ],
    [
      'an orderBy on a bad field',
      { collection: 'e', orderBy: { field: 'Bad-name' } },
      'bad_string',
    ],
    ['a bad where field', { collection: 'e', where: { 'Bad-name': 1 } }, 'bad_string'],
  ])('refuse %s', (_name, query, code) => {
    const tree = treeWith({ type: 'text', value: 'x' }, { q: { query } });
    expect(validateTree(tree)).toMatchObject({ ok: false, code });
  });

  it('count with record sources toward the limit of 4', () => {
    const record = { record: { collection: 'notes', id: 'n1' } };
    const query = { query: { collection: 'notes' } };
    const four = { a: record, b: query, c: query, d: record };
    expect(validateTree(treeWith({ type: 'text', value: 'x' }, four)).ok).toBe(true);
    const five = { ...four, e: query };
    expect(validateTree(treeWith({ type: 'text', value: 'x' }, five))).toMatchObject({
      ok: false,
      code: 'too_many_items',
    });
  });

  it('bind panel data { items, truncated } of valid records', () => {
    const result = validatePanel(pagePanel({ items: [ROW], truncated: false }));
    expect(result.ok).toBe(true);
    expect(validatePanel(pagePanel({ items: [], truncated: true })).ok).toBe(true);
  });

  it.each([
    ['null', null, 'bad_type'],
    ['no truncated', { items: [] }, 'missing_field'],
    ['an extra member', { items: [], truncated: false, total: 3 }, 'unknown_key'],
    ['a non-boolean truncated', { items: [], truncated: 'no' }, 'bad_type'],
    ['an invalid record', { items: [{ id: 'r1' }], truncated: false }, 'missing_field'],
    [
      'more than 50 records',
      { items: Array.from({ length: 51 }, () => ROW), truncated: false },
      'too_many_items',
    ],
  ])('refuse panel data that is %s', (_name, data, code) => {
    const result = validatePanel(pagePanel(data));
    expect(result).toMatchObject({ ok: false, code });
  });
});

describe('createRecord forms', () => {
  it('are accepted with or without set', () => {
    expect(validateTree(treeWith(CREATE_FORM)).ok).toBe(true);
    const bare = { ...CREATE_FORM, submit: { createRecord: { collection: 'equipment' } } };
    expect(validateTree(treeWith(bare)).ok).toBe(true);
  });

  it('refuse a set field that is also a field of the form', () => {
    const clash = {
      ...CREATE_FORM,
      submit: { createRecord: { collection: 'equipment', set: { name: 'x' } } },
    };
    expect(validateTree(treeWith(clash))).toMatchObject({ ok: false, code: 'bad_scope' });
  });

  it('refuse saveRecord and createRecord together', () => {
    const both = {
      ...CREATE_FORM,
      submit: {
        saveRecord: { collection: 'equipment', id: 'r1' },
        createRecord: { collection: 'equipment' },
      },
    };
    const tree = treeWith(both, { r: { record: { collection: 'equipment', id: 'r1' } } });
    expect(validateTree(tree)).toMatchObject({ ok: false, code: 'bad_scope' });
  });

  it.each([
    ['a data binding in set', { collection: 'e', set: { a: { bind: 'data.x.y' } } }, 'bad_bind'],
    ['an unknown member', { collection: 'e', id: 'r1' }, 'unknown_key'],
    [
      'more than 8 set fields',
      {
        collection: 'e',
        set: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`f${i}`, 'v'])),
      },
      'too_many_items',
    ],
  ])('refuse %s', (_name, createRecord, code) => {
    const form = { ...CREATE_FORM, submit: { createRecord } };
    expect(validateTree(treeWith(form))).toMatchObject({ ok: false, code });
  });
});

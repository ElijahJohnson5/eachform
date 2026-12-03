// Phase 2 draft nodes (form, fields, list, button) and record sources through the validator.
// The per-rule cases live in `draft-fixtures/` (run by conformance.test.ts); this file covers
// the limits, the normalized output and the scope rules with their codes.
//
// `then` is the wire name of a `when` node's branch; these objects are never awaited.
/* oxlint-disable unicorn/no-thenable */
import { describe, expect, it } from 'vitest';

import { DRAFT_LIMITS } from './draft.ts';
import {
  INSPECTION_SOURCE,
  JOB_REQUEST,
  buttonNode,
  checkboxNode,
  formNode,
  inspectionPanel,
  inspectionTree,
  panel,
  treeWith,
} from './test-fixtures.ts';
import { validatePanel, validateTree } from './validate.ts';

/** `"ok"` or `"<code> <path>"`. */
function outcome(tree: unknown): string {
  const result = validateTree(tree);
  return result.ok ? 'ok' : `${result.code} ${result.path}`;
}

const text = (value: unknown): unknown => ({ type: 'text', value });
const checkbox = (name: string): unknown => ({ type: 'checkbox', name, label: name });
const form = (id: string, children: unknown[] = []): unknown => formNode(children, { id });
const list = (item: unknown, bind = 'data.job.lines'): unknown => ({
  type: 'list',
  items: { bind },
  item,
});
/** A stack of `count` empty forms with distinct ids. */
const forms = (count: number): unknown =>
  treeWith({
    type: 'stack',
    children: Array.from({ length: count }, (_, i) => form(`form-${String(i)}`)),
  });
/** `count` record sources with distinct keys. */
const sources = (count: number): Record<string, unknown> =>
  Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `r${String(i)}`,
      { record: { collection: 'inspections', id: `id${String(i)}` } },
    ]),
  );
/** A form with one select of `count` options. */
const select = (count: number): unknown =>
  treeWith(
    formNode([
      {
        type: 'select',
        name: 'pick',
        label: 'Pick',
        options: Array.from({ length: count }, (_, i) => ({ value: String(i), label: 'x' })),
      },
    ]),
  );

describe('validateTree: Phase 2 nodes', () => {
  it('accepts the inspection checklist and returns a normalized copy', () => {
    const result = validateTree(inspectionTree());
    expect(result.ok && result.value).toEqual({
      protocol: 1,
      data: { inspection: { record: { collection: 'inspections', id: { bind: 'slot.jobId' } } } },
      root: {
        type: 'form',
        id: 'inspection',
        submitLabel: 'Save checklist',
        submit: { saveRecord: { collection: 'inspections', id: { bind: 'slot.jobId' } } },
        children: [
          {
            type: 'checkbox',
            name: 'photos',
            label: 'Photos uploaded',
            value: { bind: 'data.inspection.photos' },
          },
          {
            type: 'checkbox',
            name: 'wiring',
            label: 'Wiring checked',
            value: { bind: 'data.inspection.wiring' },
          },
        ],
      },
    });
  });

  it('keeps every field property of inputs and selects', () => {
    const number = {
      type: 'input',
      name: 'reading',
      label: 'Reading',
      inputType: 'number',
      min: -1.5,
      max: 10,
      value: 3,
    };
    const textInput = {
      type: 'input',
      name: 'notes',
      label: 'Notes',
      inputType: 'text',
      maxLength: 1,
    };
    const selectField = {
      type: 'select',
      name: 'outcome',
      label: 'Outcome',
      options: [{ value: 'pass', label: 'Pass' }],
      value: 'pass',
    };
    const result = validateTree(treeWith(formNode([number, textInput, selectField])));
    expect(result.ok && result.value.root).toEqual(formNode([number, textInput, selectField]));
  });

  it('accepts a thenAction with form.* binds and no saveRecord', () => {
    const tree = treeWith(
      formNode([checkbox('photos')], {
        submit: {
          thenAction: {
            name: 'jobs.recordInspection',
            input: { jobId: { bind: 'slot.jobId' }, photos: { bind: 'form.photos' }, note: 'x' },
          },
        },
      }),
    );
    expect(outcome(tree)).toBe('ok');
  });

  it('counts fields per form, across stacks and condition branches', () => {
    const many = Array.from({ length: DRAFT_LIMITS.maxFormFields }, (_, i) =>
      checkbox(`f${String(i)}`),
    );
    expect(outcome(treeWith(form('a', many)))).toBe('ok');
    const nested = [
      { type: 'stack', children: many },
      { type: 'when', test: { truthy: 1 }, then: checkbox('extra') },
    ];
    expect(outcome(treeWith(form('a', nested)))).toBe('too_many_items /root/children/1/then');
    // Field names are per form: two forms may both have `photos`.
    expect(
      outcome(
        treeWith({
          type: 'stack',
          children: [form('a', [checkbox('photos')]), form('b', [checkbox('photos')])],
        }),
      ),
    ).toBe('ok');
  });

  it('allows at most 4 forms per tree', () => {
    expect(outcome(forms(DRAFT_LIMITS.maxForms))).toBe('ok');
    expect(outcome(forms(DRAFT_LIMITS.maxForms + 1))).toBe('too_many_items /root/children/4');
  });

  it('allows at most 4 record sources per tree (resource calls do not count)', () => {
    expect(outcome(treeWith(text('x'), { ...sources(4), job: JOB_REQUEST }))).toBe('ok');
    expect(outcome(treeWith(text('x'), sources(5)))).toBe('too_many_items /data/r4');
  });

  it('allows 1 to 32 select options', () => {
    expect(outcome(select(DRAFT_LIMITS.maxSelectOptions))).toBe('ok');
    expect(outcome(select(DRAFT_LIMITS.maxSelectOptions + 1))).toBe(
      'too_many_items /root/children/0/options',
    );
    expect(outcome(select(0))).toBe('bad_type /root/children/0/options');
  });

  it('counts list items and form children as nodes and depth', () => {
    // list (1) > item stack (2) > text (3): depth 3, three nodes.
    const tree = treeWith(list({ type: 'stack', children: [text('x')] }), { job: JOB_REQUEST });
    expect(outcome(tree)).toBe('ok');
    let deep: unknown = text('leaf');
    for (let i = 0; i < 11; i += 1) deep = list(deep, i === 10 ? 'data.job.lines' : 'item.lines');
    expect(outcome(treeWith(deep, { job: JOB_REQUEST }))).toBe('ok');
    expect(outcome(treeWith(list(deep), { job: JOB_REQUEST }))).toMatch(/^too_deep /);
  });
});

describe('validateTree: binding scopes', () => {
  it('allows item.* only inside a list item, including nested lists', () => {
    expect(outcome(treeWith(list(text({ bind: 'item.name' })), { job: JOB_REQUEST }))).toBe('ok');
    expect(
      outcome(
        treeWith(list(list(text({ bind: 'item.name' }), 'item.parts')), { job: JOB_REQUEST }),
      ),
    ).toBe('ok');
    expect(outcome(treeWith(text({ bind: 'item.name' })))).toBe('bad_scope /root/value/bind');
    expect(outcome(treeWith(list(text('x'), 'item.lines')))).toBe('bad_scope /root/items/bind');
  });

  it('allows item.* in conditions and key-value rows inside a list item', () => {
    const item = {
      type: 'when',
      test: { eq: [{ bind: 'item.status' }, 'open'] },
      then: { type: 'keyValue', items: [{ label: 'Qty', value: { bind: 'item.qty' } }] },
    };
    expect(outcome(treeWith(list(item), { job: JOB_REQUEST }))).toBe('ok');
  });

  it('never accepts form.* outside a thenAction (it is never rendered)', () => {
    for (const node of [
      text({ bind: 'form.photos' }),
      { type: 'badge', value: { bind: 'form.photos' } },
      { type: 'keyValue', items: [{ label: 'x', value: { bind: 'form.photos' } }] },
      { type: 'when', test: { truthy: { bind: 'form.photos' } }, then: text('x') },
    ]) {
      expect(outcome(treeWith(formNode([checkbox('photos'), node])))).toMatch(/^bad_scope /);
    }
    expect(outcome(treeWith(buttonNode({ input: { p: { bind: 'form.photos' } } })))).toBe(
      'bad_scope /root/input/p/bind',
    );
  });

  it('rejects item.* in action input even inside a list', () => {
    const tree = treeWith(list(buttonNode({ input: { id: { bind: 'item.id' } } })), {
      job: JOB_REQUEST,
    });
    expect(outcome(tree)).toBe('bad_scope /root/item/input/id/bind');
  });

  it('allows data.* only for declared keys in action input', () => {
    expect(outcome(treeWith(buttonNode({ input: { v: { bind: 'data.job.valueCents' } } })))).toBe(
      'undeclared_data /root/input/v/bind',
    );
    expect(
      outcome(
        treeWith(buttonNode({ input: { v: { bind: 'data.job.valueCents' } } }), {
          job: JOB_REQUEST,
        }),
      ),
    ).toBe('ok');
  });

  it('places fields in forms, forms outside forms and lists, buttons outside forms', () => {
    expect(outcome(treeWith(checkbox('photos')))).toBe('bad_scope /root');
    expect(outcome(treeWith(formNode([form('inner')])))).toBe('bad_scope /root/children/0');
    expect(outcome(treeWith(formNode([buttonNode()])))).toBe('bad_scope /root/children/0');
    expect(outcome(treeWith(list(form('in-list')), { job: JOB_REQUEST }))).toBe(
      'bad_scope /root/item',
    );
    expect(outcome(treeWith(formNode([list(checkbox('photos'))]), { job: JOB_REQUEST }))).toBe(
      'bad_scope /root/children/0/item',
    );
    // A list without fields is fine inside a form; a button is fine inside a list.
    expect(
      outcome(treeWith(formNode([list(text({ bind: 'item.x' }))]), { job: JOB_REQUEST })),
    ).toBe('ok');
    expect(outcome(treeWith(list(buttonNode()), { job: JOB_REQUEST }))).toBe('ok');
  });
});

describe('validatePanel: record sources', () => {
  it('accepts a missing record as null and an existing one as an object', () => {
    expect(validatePanel(inspectionPanel(null)).ok).toBe(true);
    const result = validatePanel(inspectionPanel({ version: 2, photos: true }));
    expect(result.ok && result.value.data).toEqual({ inspection: { version: 2, photos: true } });
  });

  it('rejects null for a resource source and non-objects for a record', () => {
    const tree = treeWith(text('x'), { job: JOB_REQUEST, inspection: INSPECTION_SOURCE });
    const reject = (data: Record<string, unknown>): string => {
      const result = validatePanel(panel({ tree, data }));
      return result.ok ? 'ok' : `${result.code} ${result.path}`;
    };
    expect(reject({ job: {}, inspection: null })).toBe('ok');
    expect(reject({ job: null, inspection: null })).toBe('bad_type /data/job');
    expect(reject({ job: {}, inspection: [1] })).toBe('bad_type /data/inspection');
    expect(reject({ job: {}, inspection: 'x' })).toBe('bad_type /data/inspection');
    expect(reject({ job: {} })).toBe('data_mismatch /data');
  });

  it('isolates an invalid form: the panel fails, not the response', () => {
    const bad = panel({ tree: treeWith(checkboxNode('photos', 'Photos')), panelId: 'bad-panel' });
    expect(validatePanel(bad).ok).toBe(false);
    expect(validatePanel(inspectionPanel(null)).ok).toBe(true);
  });
});

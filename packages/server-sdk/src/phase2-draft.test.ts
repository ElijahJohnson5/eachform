import { ProtocolError } from '@adaptive/protocol';
import { describe, expect, it } from 'vitest';

import {
  checkDraftUiTree,
  parseSubmitRequest,
  validateDraftSlotResolution,
  validateDraftSlotResponse,
} from './phase2-draft.ts';
import { BUTTON, FORM, TREE, formPanel } from './test-phase2.ts';

const PHASE1_PANEL = {
  feature: 'installation-compliance',
  panelId: 'inspection-panel',
  tree: {
    protocol: 1,
    data: { job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } } },
    root: { type: 'text', value: { bind: 'data.job.status' } },
  },
  data: { job: { resource: 'jobs.get', input: { jobId: 'job_1' } } },
};

function bytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

const FIVE_FORMS: unknown[] = [];
for (const id of ['a', 'b', 'c', 'd', 'e']) FIVE_FORMS.push({ ...FORM, id: `form-${id}` });

function resolution(panels: unknown[]) {
  return { generation: 1, traceId: 'a'.repeat(32), panels };
}

function stage(run: () => void): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    if (error instanceof ProtocolError) return error.stage;
    throw error;
  }
}

const tree = (root: unknown, data: Record<string, unknown> = TREE.data) => ({
  protocol: 1,
  data,
  root,
});

describe('draft slot resolution', () => {
  it('accepts Phase 1 resolutions unchanged and the Phase 2 additions', () => {
    expect(stage(() => validateDraftSlotResolution(resolution([PHASE1_PANEL])))).toBeUndefined();
    expect(stage(() => validateDraftSlotResolution(resolution([formPanel()])))).toBeUndefined();
  });

  it('rejects a record source that reads another collection than the tree declares', () => {
    const panel = formPanel('job_1', {
      data: {
        job: { resource: 'jobs.get', input: { jobId: 'job_1' } },
        inspection: { record: { collection: 'other', id: 'job_1' } },
      },
    });
    expect(stage(() => validateDraftSlotResolution(resolution([panel])))).toBe('semantic');
  });

  it('rejects unknown node members, malformed ids and record ids', () => {
    const bad = formPanel('job_1', {
      data: {
        job: { resource: 'jobs.get', input: { jobId: 'job_1' } },
        inspection: { record: { collection: 'inspections', id: '../tenant-b' } },
      },
    });
    expect(stage(() => validateDraftSlotResolution(resolution([bad])))).toBe('schema');
    const script = { ...BUTTON, onClick: 'alert(1)' };
    expect(stage(() => checkTree(tree(script)))).toBe('schema');
  });
});

/** Schema plus semantics for one tree, through a one-panel resolution. */
function checkTree(value: unknown): void {
  validateDraftSlotResolution(
    resolution([
      {
        feature: 'f',
        panelId: 'p',
        tree: value,
        data: {
          job: { resource: 'jobs.get', input: { jobId: 'job_1' } },
          inspection: { record: { collection: 'inspections', id: 'job_1' } },
        },
      },
    ]),
  );
}

describe('draft tree semantics', () => {
  it.each([
    [
      'duplicate form and button ids',
      { type: 'stack', children: [FORM, { ...BUTTON, id: 'inspection' }] },
    ],
    ['a field outside a form', { type: 'checkbox', name: 'photos', label: 'Photos' }],
    ['a form inside a form', { ...FORM, children: [{ ...FORM, id: 'inner' }] }],
    ['a form inside a list', { type: 'list', items: { bind: 'data.job.items' }, item: FORM }],
    ['an item binding outside a list', { type: 'text', value: { bind: 'item.name' } }],
    [
      'a form binding naming no field',
      {
        ...FORM,
        submit: {
          thenAction: { name: 'jobs.recordInspection', input: { complete: { bind: 'form.nope' } } },
        },
      },
    ],
    ['duplicate field names', { ...FORM, children: [FORM.children[0], FORM.children[0]] }],
    [
      'more than 4 forms',
      {
        type: 'stack',
        children: FIVE_FORMS,
      },
    ],
  ])('rejects %s', (_, root) => {
    expect(stage(() => checkTree(tree(root)))).toBe('semantic');
  });

  it('rejects form bindings outside thenAction and data bindings in thenAction', () => {
    expect(stage(() => checkTree(tree({ type: 'text', value: { bind: 'form.photos' } })))).toBe(
      'schema',
    );
    const dataInAction = {
      ...FORM,
      submit: { thenAction: { name: 'jobs.x', input: { status: { bind: 'data.job.status' } } } },
    };
    expect(stage(() => checkTree(tree(dataInAction)))).toBe('schema');
  });

  it('allows item bindings inside a list and buttons in list items', () => {
    const list = {
      type: 'list',
      items: { bind: 'data.job.items' },
      item: { type: 'stack', children: [{ type: 'text', value: { bind: 'item.name' } }, BUTTON] },
    };
    expect(() => checkDraftUiTree(tree(list))).not.toThrow();
  });
});

describe('draft slot response', () => {
  it('accepts null record data and form states', () => {
    const response = {
      panels: [
        {
          feature: 'f',
          panelId: 'p',
          diagnosticId: 'b'.repeat(32),
          tree: TREE,
          data: { job: { id: 'job_1' }, inspection: null },
          forms: { inspection: { expectedVersion: null } },
        },
      ],
    };
    expect(stage(() => validateDraftSlotResponse(response))).toBeUndefined();
  });
});

describe('submit request', () => {
  const base = {
    slot: 'job.details.sidebar',
    slotContext: { jobId: 'job_1' },
    feature: 'installation-compliance',
    panelId: 'inspection-panel',
    idempotencyKey: '0123456789abcdef0123456789abcdef',
  };

  it('accepts a form or a button trigger', () => {
    expect(() =>
      parseSubmitRequest(
        bytes({ ...base, formId: 'inspection', values: {}, expectedVersion: null }),
      ),
    ).not.toThrow();
    expect(() => parseSubmitRequest(bytes({ ...base, buttonId: 'request-review' }))).not.toThrow();
  });

  it.each([
    ['no trigger', base],
    ['both triggers', { ...base, formId: 'a', buttonId: 'b' }],
    ['identity in the body', { ...base, formId: 'a', tenantId: 'tenant-b' }],
    ['a forged tree', { ...base, formId: 'a', tree: TREE }],
    ['an uppercase key', { ...base, formId: 'a', idempotencyKey: 'A'.repeat(32) }],
    ['a short key', { ...base, formId: 'a', idempotencyKey: 'abc' }],
    ['a bad field name', { ...base, formId: 'a', values: { 'Bad-Name': 1 } }],
    ['a zero version', { ...base, formId: 'a', expectedVersion: 0 }],
  ])('rejects %s', (_, body) => {
    expect(stage(() => parseSubmitRequest(bytes(body)))).toBe('schema');
  });

  it('rejects oversized bodies before parsing', () => {
    const big = { ...base, formId: 'a', values: { notes: 'x'.repeat(17_000) } };
    expect(stage(() => parseSubmitRequest(bytes(big)))).toBe('limits');
  });
});

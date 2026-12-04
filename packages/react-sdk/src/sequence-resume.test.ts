import { describe, expect, it } from 'vitest';

import type { SubmitOutcome } from './client.ts';
import type { FormNode, ValidPanel } from './protocol.ts';
import { pendingAfter, transitionVersion } from './sequence-resume.ts';

const FORM: FormNode = {
  type: 'form',
  id: 'resolve',
  submit: {
    steps: [
      {
        id: 'resolve',
        transition: { record: 'issue', field: 'status', from: ['open'], to: 'resolved' },
      },
      { id: 'note', action: { name: 'jobs.addNote', input: { text: { bind: 'form.note' } } } },
    ],
  },
  children: [{ type: 'input', inputType: 'text', name: 'note', label: 'Note' }],
};

function panel(version: number | undefined): ValidPanel {
  return {
    feature: 'issues',
    panelId: 'issue',
    diagnosticId: '0'.repeat(32),
    tree: {
      protocol: 1,
      data: { issue: { record: { collection: 'issues', id: { bind: 'slot.recordId' } } } },
      root: FORM,
    },
    data: version === undefined ? { issue: null } : { issue: { id: 'iss_1', version, body: {} } },
  };
}

const KEY = 'a'.repeat(32);

describe('action sequences in the browser', () => {
  it('sends the version of the record the transition moves', () => {
    expect(transitionVersion(FORM, panel(3))).toBe(3);
    expect(transitionVersion(FORM, panel(undefined))).toBeNull();
    const actionOnly: FormNode = {
      ...FORM,
      submit: { steps: [{ id: 'note', action: { name: 'jobs.addNote', input: {} } }] },
    };
    expect(transitionVersion(actionOnly, panel(3))).toBeUndefined();
  });

  it('keeps an incomplete attempt to send again, and forgets any other', () => {
    const incomplete: SubmitOutcome = {
      kind: 'rejected',
      idempotencyKey: KEY,
      problem: { status: 500, code: 'sequence_incomplete', fieldErrors: [], reasons: [] },
    };
    expect(pendingAfter(incomplete, { note: 'x' }, 3)).toEqual({
      idempotencyKey: KEY,
      values: { note: 'x' },
      expectedVersion: 3,
    });
    const refused: SubmitOutcome = {
      kind: 'rejected',
      idempotencyKey: KEY,
      problem: { status: 403, code: 'forbidden', fieldErrors: [], reasons: [] },
    };
    expect(pendingAfter(refused, { note: 'x' }, 3)).toBeUndefined();
    expect(pendingAfter({ kind: 'ok', panel: null, idempotencyKey: KEY }, {}, 3)).toBeUndefined();
  });
});

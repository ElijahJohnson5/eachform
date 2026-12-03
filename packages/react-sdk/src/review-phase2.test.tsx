// WP-P2R security review of Phase 2: React SDK side (docs/phase2/security-review.md). These pin
// properties that held: stored and submitted values only ever render as text, a submit answer
// for one panel never shows up in another, and every attempt carries its own CSPRNG key.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import {
  INSPECTION_SOURCE,
  asRecord,
  checkboxNode,
  formNode,
  inspectionPanel,
  panel,
  treeWith,
} from './test-fixtures.ts';
import { harness, problem, refreshedAnswer, renderSlot } from './test-harness.ts';

afterEach(cleanup);

const HTML = '<img src=x onerror="alert(1)"><a href="javascript:alert(2)">x</a><script>3</script>';

/** A panel showing the stored `notes` as text, as a key-value item and in a text input. */
function notesPanel(notes: string, overrides: Record<string, unknown> = {}) {
  const root = {
    type: 'stack',
    children: [
      { type: 'text', value: { bind: 'data.inspection.body.notes' } },
      {
        type: 'keyValue',
        items: [{ label: 'Notes', value: { bind: 'data.inspection.body.notes' } }],
      },
      formNode(
        [
          checkboxNode('photos', 'Photos uploaded'),
          {
            type: 'input',
            inputType: 'text',
            name: 'notes',
            label: 'Notes field',
            value: { bind: 'data.inspection.body.notes' },
          },
        ],
        { submitLabel: 'Save checklist' },
      ),
    ],
  };
  return panel({
    tree: treeWith(root, { inspection: INSPECTION_SOURCE }),
    data: { inspection: asRecord({ photos: true, notes }) },
    ...overrides,
  });
}

describe('held: stored values are data, never markup', () => {
  it('renders record bodies written by other users as text and input values only', async () => {
    const h = harness([notesPanel(HTML)]);
    renderSlot(h);
    const field = await screen.findByRole('textbox', { name: 'Notes field' });
    expect(field instanceof HTMLInputElement ? field.value : '').toBe(HTML);
    expect(screen.getAllByText(HTML).length).toBeGreaterThanOrEqual(2);
    expect(document.querySelector('img, script, a, [onerror], [href]')).toBeNull();
  });

  it('renders the current record of a 409 and a refreshed panel as text too', async () => {
    const h = harness([notesPanel('mine')]);
    h.answer(
      problem(409, {
        current: { version: 4, value: { photos: true, notes: HTML } },
        panel: notesPanel(HTML),
      }),
    );
    renderSlot(h);
    await userEvent.click(await screen.findByRole('button', { name: 'Save checklist' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Reload' }));
    expect((await screen.findAllByText(HTML)).length).toBeGreaterThanOrEqual(2);
    expect(document.querySelector('img, script, a, [onerror], [href]')).toBeNull();
  });
});

describe('held: one panel’s answers stay in that panel', () => {
  it('ignores a refreshed panel of another feature and reloads instead of showing it', async () => {
    const h = harness([inspectionPanel({ photos: false, wiring: true })]);
    // A submit answer naming another feature (a bug or a forged answer): its data must not
    // replace this panel.
    h.answer(refreshedAnswer(notesPanel('other feature data', { feature: 'payroll-notes' })));
    renderSlot(h);
    await userEvent.click(await screen.findByRole('button', { name: 'Save checklist' }));
    // The answer is handled asynchronously after the click: wait until it was refused, so the
    // check that its data is absent is not vacuous.
    await waitFor(() =>
      expect(h.events.some((event) => event.kind === 'invalid_panel')).toBe(true),
    );
    expect(screen.queryByText('other feature data')).toBeNull();
  });

  it('a submit in one panel names only that panel and leaves the other untouched', async () => {
    const first = notesPanel('first panel');
    const second = notesPanel('second panel', { feature: 'second-feature' });
    const h = harness([first, second]);
    h.answer(refreshedAnswer(notesPanel('second panel saved', { feature: 'second-feature' })));
    renderSlot(h);
    const buttons = await screen.findAllByRole('button', { name: 'Save checklist' });
    await userEvent.click(buttons[1] ?? document.body);
    expect(await screen.findAllByText('second panel saved')).not.toHaveLength(0);
    expect(screen.getAllByText('first panel')).not.toHaveLength(0);
    expect(h.submits()).toHaveLength(1);
    expect(h.submits()[0]).toMatchObject({ feature: 'second-feature' });
    expect(within(document.body).queryByText('second panel')).toBeNull();
  });
});

describe('held: idempotency keys', () => {
  it('uses a fresh 128-bit key per attempt and the same key only for the automatic retry', async () => {
    const h = harness([inspectionPanel({ photos: false, wiring: true })]);
    h.answer(
      problem(503, { code: 'busy' }),
      refreshedAnswer(inspectionPanel({ photos: false, wiring: true, version: 4 })),
      refreshedAnswer(inspectionPanel({ photos: false, wiring: true, version: 5 })),
    );
    renderSlot(h);
    await userEvent.click(await screen.findByRole('button', { name: 'Save checklist' }));
    await screen.findByText('Saved.');
    await userEvent.click(screen.getByRole('button', { name: 'Save checklist' }));
    const keys = h.submits().map((body) => body['idempotencyKey']);
    expect(keys).toHaveLength(3);
    for (const key of keys) expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });
});

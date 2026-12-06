/* oxlint-disable unicorn/no-thenable -- `when` nodes have a `then` branch */
// Conditional fields and computed values in a live form (ADR-0037): the shared form-rule
// fixtures through the renderer's own value parsing, then a quote form with the default
// adapters: a reason that opens when the status is Rejected and must then be filled in, a total
// that follows quantity × unit price as you type, a hidden reason never sent, focus and motion.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { collectFields, formRules } from './form-fields.tsx';
import type { FormNode, UiNode } from './protocol.ts';
import { asRecord, formNode, panel, treeWith } from './test-fixtures.ts';
import { harness, refreshedAnswer, renderSlot } from './test-harness.ts';
import { validateTree } from './validate.ts';

afterEach(cleanup);

// --- Shared fixtures -----------------------------------------------------------------------------

interface RulesCase {
  readonly name: string;
  readonly scope: {
    data: Record<string, never>;
    slot: Record<string, never>;
    now?: { today: string; timeZone: string };
  };
  readonly children: UiNode[];
  readonly values: Record<string, string | number | boolean | null>;
  readonly hidden: readonly string[];
  readonly required: readonly string[];
}

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../../../protocol/fixtures');
const parsed: { cases: RulesCase[] } = JSON.parse(
  readFileSync(join(FIXTURES, 'expressions/form-rules.json'), 'utf8'),
);

/** A typed fixture value as the control holds it (money in USD, two decimal places). */
function controlValue(type: string, value: string | number | boolean | null): string | boolean {
  if (typeof value === 'boolean') return value;
  if (value === null) return '';
  if (type === 'moneyInput' && typeof value === 'number') return (value / 100).toFixed(2);
  return String(value);
}

describe('form rule fixtures in the renderer', () => {
  it.each(parsed.cases.map((entry) => [entry.name, entry] as const))('%s', (_, fixture) => {
    const form: FormNode = {
      type: 'form',
      id: 'f',
      submit: { createRecord: { collection: 'c', set: {} } },
      children: fixture.children,
    };
    const raw: Record<string, string | boolean> = {};
    for (const field of collectFields(form.children)) {
      const value = fixture.values[field.name];
      if (value !== undefined) raw[field.name] = controlValue(field.type, value);
    }
    const rules = formRules(form, raw, fixture.scope);
    expect([...rules.hidden].toSorted()).toStrictEqual(fixture.hidden);
    expect([...rules.required].toSorted()).toStrictEqual(fixture.required);
  });
});

// --- A quote form --------------------------------------------------------------------------------

const REJECTED = { eq: [{ bind: 'form.status' }, 'rejected'] };
const QUOTE_SOURCE = { record: { collection: 'inspections', id: { bind: 'slot.jobId' } } };

function quotePanel(stored: Record<string, unknown> = { version: 1 }): Record<string, unknown> {
  return panel({
    tree: treeWith(
      formNode(
        [
          {
            type: 'select',
            name: 'status',
            label: 'Status',
            options: [
              { value: 'open', label: 'Open' },
              { value: 'rejected', label: 'Rejected' },
            ],
            value: { bind: 'data.inspection.body.status' },
          },
          {
            type: 'when',
            test: REJECTED,
            then: { type: 'textArea', name: 'reason', label: 'Reason', requiredWhen: REJECTED },
          },
          { type: 'input', inputType: 'number', name: 'quantity', label: 'Quantity', min: 0 },
          { type: 'moneyInput', name: 'unitPrice', label: 'Unit price', currency: 'USD' },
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
        { submitLabel: 'Save quote' },
      ),
      { inspection: QUOTE_SOURCE },
    ),
    data: { inspection: asRecord(stored) },
  });
}

describe('a reason shown and required when the status is rejected', () => {
  it('is a valid tree', () => {
    expect(validateTree(quotePanel()['tree'])).toEqual(expect.objectContaining({ ok: true }));
  });

  it('opens the reason when Rejected is chosen and closes it again', async () => {
    const user = userEvent.setup();
    renderSlot(harness([quotePanel()]));
    const status = await screen.findByLabelText('Status');
    expect(screen.queryByRole('textbox', { name: 'Reason' })).toBeNull();
    await user.selectOptions(status, 'rejected');
    const reason = screen.getByRole('textbox', { name: 'Reason' });
    expect(reason).toHaveProperty('required', true);
    // The visible note is not part of the accessible name.
    expect(screen.getByText('Required').getAttribute('aria-hidden')).toBe('true');
    await user.selectOptions(status, 'open');
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Reason' })).toBeNull());
  });

  it('refuses to send a rejected quote without a reason, with the server message', async () => {
    const user = userEvent.setup();
    const h = harness([quotePanel()]);
    renderSlot(h);
    await user.selectOptions(await screen.findByLabelText('Status'), 'rejected');
    await user.click(screen.getByRole('button', { name: 'Save quote' }));
    expect(h.submits()).toHaveLength(0);
    expect(await screen.findByText('This field is required.')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Reason' }));
  });

  it('never sends a reason while it is hidden, and keeps what was typed', async () => {
    const user = userEvent.setup();
    const h = harness([quotePanel()]);
    h.answer(refreshedAnswer(quotePanel({ version: 2, status: 'open' })));
    renderSlot(h);
    const status = await screen.findByLabelText('Status');
    await user.selectOptions(status, 'rejected');
    await user.type(screen.getByRole('textbox', { name: 'Reason' }), 'Too expensive');
    await user.selectOptions(status, 'open');
    await user.selectOptions(status, 'rejected');
    expect(screen.getByRole('textbox', { name: 'Reason' })).toHaveProperty(
      'value',
      'Too expensive',
    );
    await user.selectOptions(status, 'open');
    await user.click(screen.getByRole('button', { name: 'Save quote' }));
    await waitFor(() => expect(h.submits()).toHaveLength(1));
    // An emptied amount clears a stored one (ADR-0035); the hidden reason is not there at all.
    expect(h.submits()[0]?.['values']).toEqual({ status: 'open', unitPrice: null });
  });
});

/** The displayed total. */
const total = (): string | null | undefined =>
  screen.getByText('Total').nextElementSibling?.textContent;

describe('a total that follows quantity × unit price', () => {
  it('updates as you type, in the currency', async () => {
    const user = userEvent.setup();
    renderSlot(harness([quotePanel()]));
    await user.type(await screen.findByLabelText('Quantity'), '3');
    expect(total()).toBe('');
    await user.type(screen.getByLabelText('Unit price'), '12.50');
    expect(total()).toBe('$37.50');
    await user.clear(screen.getByLabelText('Quantity'));
    await user.type(screen.getByLabelText('Quantity'), '1.5');
    // 1.5 × 1250 cents = 1875 cents exactly.
    expect(total()).toBe('$18.75');
  });
});

describe('focus and motion', () => {
  it('moves focus out of a branch that closes', async () => {
    const tree = treeWith(
      formNode([
        { type: 'checkbox', name: 'damaged', label: 'Damaged' },
        {
          type: 'when',
          test: { truthy: { bind: 'form.damaged' } },
          then: { type: 'input', inputType: 'text', name: 'detail', label: 'What happened' },
        },
      ]),
      { inspection: QUOTE_SOURCE },
    );
    const user = userEvent.setup();
    renderSlot(harness([panel({ tree, data: { inspection: asRecord({ version: 1 }) } })]));
    const damaged = await screen.findByLabelText('Damaged');
    await user.click(damaged);
    const detail = screen.getByLabelText('What happened');
    detail.focus();
    // Unchecked from elsewhere (a keyboard shortcut, a script): focus must not stay inside.
    act(() => damaged.click());
    expect(document.activeElement).toBe(damaged);
  });

  it('closes at once under reduced motion', async () => {
    const matchMedia = vi.fn<(query: string) => Partial<MediaQueryList>>((query: string) => ({
      matches: query.includes('reduce'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    vi.stubGlobal('matchMedia', matchMedia);
    try {
      const user = userEvent.setup();
      renderSlot(harness([quotePanel()]));
      const status = await screen.findByLabelText('Status');
      await user.selectOptions(status, 'rejected');
      await user.selectOptions(status, 'open');
      expect(screen.queryByRole('textbox', { name: 'Reason' })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** A detail of a record due on `due`, on a panel whose day is 2026-12-05 in Auckland. */
const detail = (due: string): Record<string, unknown> =>
  panel({
    tree: treeWith(
      {
        type: 'keyValue',
        items: [
          {
            label: 'Days open',
            value: { days: [{ bind: 'data.inspection.createdAt' }, { bind: 'now.today' }] },
          },
          {
            label: 'Overdue',
            value: 'Yes',
            when: {
              gt: [{ days: [{ bind: 'data.inspection.body.due' }, { bind: 'now.today' }] }, 0],
            },
          },
        ],
      },
      { inspection: QUOTE_SOURCE },
    ),
    data: { inspection: asRecord({ version: 1, due }) },
    now: { today: '2026-12-05', timeZone: 'Pacific/Auckland' },
  });

describe("the request's day", () => {
  it("counts days to the panel's day and shows a row only while its condition holds", async () => {
    renderSlot(harness([detail('2026-12-01')]));
    expect(await screen.findByText('Overdue')).toBeTruthy();
    // Created 2026-12-01T09:00Z, which is 2026-12-01 in Auckland too: four days to Dec 5.
    expect(screen.getByText('Days open').nextElementSibling?.textContent).toBe('4');
    cleanup();
    renderSlot(harness([detail('2026-12-31')]));
    await screen.findByText('Days open');
    expect(screen.queryByText('Overdue')).toBeNull();
  });
});

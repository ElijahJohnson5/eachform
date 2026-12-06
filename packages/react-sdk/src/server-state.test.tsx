// The host hook for "something on the server changed": told after a write saved, never after a
// refusal, and not at all without a provider.
import { cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EachformPage } from './eachform-page.tsx';
import { ServerStateProvider } from './server-state.tsx';
import type { ServerStateChange } from './server-state.tsx';
import { DIAGNOSTIC_ID, treeWith } from './test-fixtures.ts';
import { problem, refreshedAnswer } from './test-harness.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const PANEL = {
  feature: 'equipment-management',
  panelId: 'checkout',
  diagnosticId: DIAGNOSTIC_ID,
  tree: treeWith({
    type: 'form',
    id: 'add',
    submit: { createRecord: { collection: 'checkouts', set: { jobId: { bind: 'slot.jobId' } } } },
    children: [{ type: 'input', name: 'name', label: 'Name', inputType: 'text', maxLength: 120 }],
    submitLabel: 'Check out',
  }),
  data: {},
};

function answers(...queued: Response[]): void {
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof globalThis.fetch>(async () => {
      const next = queued.shift();
      if (next === undefined) throw new Error('no answer queued');
      return next;
    }),
  );
}

async function submit(): Promise<void> {
  const user = userEvent.setup();
  await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Ladder');
  await user.click(screen.getByRole('button', { name: 'Check out' }));
}

const page = (
  <EachformPage
    page={{ slug: 'checkout', title: 'Check out', panel: PANEL }}
    pageContext={{ jobId: 'job_1' }}
    surface="custom.page"
  />
);

describe('telling the host the server changed', () => {
  it('happens once after a write saved, naming the feature', async () => {
    answers(refreshedAnswer(PANEL));
    const seen: ServerStateChange[] = [];
    render(
      <ServerStateProvider onChange={(change) => seen.push(change)}>{page}</ServerStateProvider>,
    );
    await submit();
    await screen.findByText('Saved.');
    expect(seen).toEqual([{ kind: 'write', feature: 'equipment-management' }]);
  });

  it('does not happen for a refusal, and shows the host’s reason', async () => {
    answers(
      problem(403, {
        code: 'forbidden',
        detail: 'This job is completed, so nothing new can be added to it.',
      }),
    );
    const onChange = vi.fn<(change: ServerStateChange) => void>();
    render(<ServerStateProvider onChange={onChange}>{page}</ServerStateProvider>);
    await submit();
    await screen.findByText('This job is completed, so nothing new can be added to it.');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('is nothing without a provider', async () => {
    answers(refreshedAnswer(PANEL));
    render(page);
    await submit();
    expect(await screen.findByText('Saved.')).toBeDefined();
  });
});

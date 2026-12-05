// Live read-only preview (E4): pages read live data through `read`, and nothing a form does
// leaves the browser: saves and creates change an overlay, actions are dry runs.

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EachformPage } from './eachform-page.tsx';
import {
  PREVIEW_SAVED,
  createLivePreviewPageClient,
  describePreviewAction,
  describePreviewWrite,
} from './preview-pages.ts';
import type { LivePreviewPageClientOptions, PreviewAction, PreviewWrite } from './preview-pages.ts';
import type { JsonObject, ValidPanel } from './protocol.ts';
import { validatePanel } from './validate.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const loan = (id: string, tool: string, jobId: string): JsonObject => ({
  id,
  version: 2,
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-01T09:00:00.000Z',
  updatedBy: 'someone',
  body: { tool, jobId, status: 'out' },
});

const TREE = {
  protocol: 1,
  data: {
    loans: {
      query: { collection: 'toolLoans', where: { jobId: { bind: 'slot.jobId' } }, limit: 20 },
    },
    job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } },
  },
  root: {
    type: 'stack',
    children: [
      { type: 'text', value: { bind: 'data.job.title' } },
      {
        type: 'list',
        items: { bind: 'data.loans.items' },
        item: { type: 'text', value: { bind: 'item.body.tool' } },
      },
      {
        type: 'form',
        id: 'lend',
        submit: {
          createRecord: { collection: 'toolLoans', set: { jobId: { bind: 'slot.jobId' } } },
        },
        children: [{ type: 'input', name: 'tool', label: 'Tool', inputType: 'text' }],
        submitLabel: 'Record the loan',
      },
    ],
  },
};

const NOTE_TREE = {
  protocol: 1,
  data: { loan: { record: { collection: 'toolLoans', id: { bind: 'slot.recordId' } } } },
  root: {
    type: 'stack',
    children: [
      { type: 'text', value: { bind: 'data.loan.body.status' } },
      {
        type: 'form',
        id: 'return',
        submit: {
          steps: [
            {
              id: 'back',
              transition: { record: 'loan', field: 'status', from: ['out'], to: 'returned' },
            },
            {
              id: 'note',
              action: {
                name: 'jobs.addInternalNote',
                input: { jobId: { bind: 'data.loan.body.jobId' }, note: { bind: 'form.note' } },
              },
            },
          ],
        },
        children: [{ type: 'input', name: 'note', label: 'Note', inputType: 'text' }],
        submitLabel: 'Mark returned',
      },
    ],
  },
};

function livePanel(tree: unknown, data: JsonObject, panelId = 'job-tool-loans'): ValidPanel {
  const result = validatePanel({
    feature: 'loaner-tools',
    panelId,
    diagnosticId: 'a'.repeat(32),
    tree,
    data,
  });
  if (!result.ok) throw new Error(result.message);
  return result.value;
}

describe('live preview client', () => {
  it('shows live reads and keeps a created record in the overlay only', async () => {
    const transport = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', transport);
    const read = vi.fn<LivePreviewPageClientOptions['read']>(() =>
      Promise.resolve(
        livePanel(TREE, {
          loans: { items: [loan('l-1', 'Ladder', 'job-1')], truncated: false },
          job: { title: 'Roof inverter swap' },
        }),
      ),
    );
    const writes: PreviewWrite[] = [];
    const client = createLivePreviewPageClient({ read, onWrite: (write) => writes.push(write) });
    const pageContext = { jobId: 'job-1' };
    const panel = await client.fetchPage?.(
      { surface: 'custom.page', slug: 'job-tool-loans', pageContext },
      {},
    );
    render(
      <EachformPage
        page={{ slug: 'job-tool-loans', title: 'Tools on loan', panel }}
        pageContext={pageContext}
        surface="custom.page"
        client={client}
      />,
    );
    expect(screen.getByText('Roof inverter swap')).toBeTruthy();
    expect(screen.getByText('Ladder')).toBeTruthy();

    await userEvent.type(screen.getByLabelText('Tool'), 'Drill');
    await userEvent.click(screen.getByRole('button', { name: 'Record the loan' }));
    await waitFor(() => expect(screen.getByText('Drill')).toBeTruthy());
    expect(screen.getByText(PREVIEW_SAVED)).toBeTruthy();
    expect(screen.getByText('Ladder')).toBeTruthy();
    expect(writes).toEqual([
      {
        kind: 'create',
        collection: 'toolLoans',
        id: 'preview-1',
        values: { tool: 'Drill', jobId: 'job-1' },
      },
    ]);
    // The submit composed on the last live read: no second read, and nothing was sent.
    expect(read).toHaveBeenCalledTimes(1);
    expect(transport).not.toHaveBeenCalled();
    const [write] = writes;
    expect(write && describePreviewWrite(write)).toBe('Would add a tool loans record “Drill”.');

    // A later live read still shows the overlay on top of it.
    const again = await client.fetchPage?.(
      { surface: 'custom.page', slug: 'job-tool-loans', pageContext },
      {},
    );
    expect(again?.data['loans']).toMatchObject({
      items: [{ id: 'l-1' }, { id: 'preview-1', body: { tool: 'Drill' } }],
    });
  });

  it('runs a transition on the overlay and reports the action as a dry run', async () => {
    const transport = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', transport);
    const read = vi.fn<LivePreviewPageClientOptions['read']>(() =>
      Promise.resolve(livePanel(NOTE_TREE, { loan: loan('l-1', 'Ladder', 'job-1') }, 'loan')),
    );
    const writes: PreviewWrite[] = [];
    const actions: PreviewAction[] = [];
    const client = createLivePreviewPageClient({
      read,
      onWrite: (write) => writes.push(write),
      onAction: (action) => actions.push(action),
    });
    const pageContext = { recordId: 'l-1' };
    const panel = await client.fetchPage?.(
      { surface: 'custom.page', slug: 'loan', pageContext },
      {},
    );
    render(
      <EachformPage
        page={{ slug: 'loan', title: 'Loan', panel }}
        pageContext={pageContext}
        surface="custom.page"
        client={client}
      />,
    );
    expect(screen.getByText('out')).toBeTruthy();
    await userEvent.type(screen.getByLabelText('Note'), 'Ladder back in the van');
    await userEvent.click(screen.getByRole('button', { name: 'Mark returned' }));
    await waitFor(() => expect(screen.getByText('returned')).toBeTruthy());
    expect(writes).toEqual([
      { kind: 'save', collection: 'toolLoans', id: 'l-1', values: { status: 'returned' } },
    ]);
    expect(actions).toEqual([
      {
        action: 'jobs.addInternalNote',
        input: { jobId: 'job-1', note: 'Ladder back in the van' },
        labels: { note: 'Note' },
      },
    ]);
    const [action] = actions;
    expect(action && describePreviewAction(action)).toBe(
      'Would run Add internal note with job ID “job-1” and Note “Ladder back in the van”.',
    );
    expect(transport).not.toHaveBeenCalled();
  });

  it('refuses a submit for a page it has not read', async () => {
    const client = createLivePreviewPageClient({ read: () => Promise.resolve(null) });
    const outcome = await client.submitPageForm?.({
      surface: 'custom.page',
      slug: 'job-tool-loans',
      feature: 'loaner-tools',
      pageId: 'job-tool-loans',
      formId: 'lend',
      pageContext: {},
      values: { tool: 'Drill' },
    });
    expect(outcome).toMatchObject({ kind: 'rejected', problem: { status: 404 } });
  });
});

// Board moves in both page previews (ADR-0037): a move changes the preview's copy only, is
// reported as a dry run ("Would move “Leaking tap” to Resolved."), and never leaves the browser;
// a move the board does not declare is refused like the host would.
import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EachformPage } from './eachform-page.tsx';
import { describePreviewWrite } from './preview-bind.ts';
import type { PreviewWrite } from './preview-bind.ts';
import {
  PreviewRecordStore,
  createLivePreviewPageClient,
  createPreviewPageClient,
  previewPagePanel,
} from './preview-pages.ts';
import type { PreviewPageSpec, PreviewRecord } from './preview-pages.ts';
import { validatePanel } from './validate.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const issue = (id: string, summary: string, status: string): PreviewRecord => ({
  id,
  version: 1,
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-01T09:00:00.000Z',
  updatedBy: 'sample-dispatcher',
  body: { summary, status },
});

const BOARD_PAGE: PreviewPageSpec = {
  id: 'issue-board',
  slug: 'issue-board',
  title: 'Issue board',
  tree: {
    protocol: 1,
    data: { issues: { query: { collection: 'issues', limit: 50 } } },
    root: {
      type: 'board',
      id: 'issues',
      source: 'issues',
      field: 'status',
      columns: [
        { value: 'open', label: 'Open' },
        { value: 'resolved', label: 'Resolved' },
      ],
      title: { bind: 'item.body.summary' },
      moves: [{ from: ['open'], to: 'resolved' }],
    },
  },
};

const store = (): PreviewRecordStore =>
  new PreviewRecordStore({
    issues: [issue('i1', 'Leaking tap', 'open'), issue('i2', 'Cracked pane', 'resolved')],
  });

const titlesIn = (lane: string): string[] => {
  const list = screen.queryByRole('list', { name: new RegExp(`^${lane},`) });
  return list === null
    ? []
    : within(list)
        .getAllByRole('listitem')
        .map((item) => item.querySelector('.eachform-board__title')?.textContent ?? '');
};

describe('board preview', () => {
  it('moves a card in the sample copy and reports the dry run', async () => {
    const transport = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', transport);
    const records = store();
    const writes: PreviewWrite[] = [];
    const client = createPreviewPageClient({
      feature: 'issues',
      pages: [BOARD_PAGE],
      store: records,
      resources: {},
      onWrite: (write) => writes.push(write),
    });
    render(
      <EachformPage
        page={{
          slug: BOARD_PAGE.slug,
          title: BOARD_PAGE.title,
          panel: previewPagePanel('issues', BOARD_PAGE, records, {}, {}),
        }}
        pageContext={{}}
        surface="custom.page"
        client={client}
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move “Leaking tap” to…' }));
    await user.click(screen.getByRole('menuitem', { name: 'Resolved' }));
    await screen.findByText('Would move “Leaking tap” to Resolved. Only in this preview.');
    expect(titlesIn('Resolved')).toEqual(['Leaking tap', 'Cracked pane']);
    expect(writes.map(describePreviewWrite)).toEqual(['Would move “Leaking tap” to Resolved.']);
    expect(transport).not.toHaveBeenCalled();
  });

  it('refuses a move the board does not declare, on live data too, and changes nothing', async () => {
    const live = validatePanel(previewPagePanel('issues', BOARD_PAGE, store(), {}, {}));
    if (!live.ok) throw new Error('fixture is invalid');
    const writes: PreviewWrite[] = [];
    const client = createLivePreviewPageClient({
      read: () => Promise.resolve(live.value),
      onWrite: (write) => writes.push(write),
    });
    const request = { surface: 'custom.page', slug: BOARD_PAGE.slug, pageContext: {} };
    await client.fetchPage?.(request);
    const submission = {
      ...request,
      feature: 'issues',
      pageId: 'issue-board',
      formId: 'issues',
      values: {},
      expectedVersion: 1,
    };
    const refused = await client.submitPageForm?.({
      ...submission,
      move: { record: 'i2', to: 'open' },
    });
    expect(refused).toMatchObject({
      kind: 'rejected',
      problem: { code: 'transition_not_allowed' },
    });
    const moved = await client.submitPageForm?.({
      ...submission,
      move: { record: 'i1', to: 'resolved' },
    });
    expect(moved).toMatchObject({
      kind: 'ok',
      message: 'Would move “Leaking tap” to Resolved. Only in this preview.',
    });
    expect(writes).toEqual([
      {
        kind: 'move',
        collection: 'issues',
        id: 'i1',
        values: { status: 'resolved' },
        title: 'Leaking tap',
        column: 'Resolved',
      },
    ]);
  });
});

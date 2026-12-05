// Summaries in both page previews (ADR-0036): the synthetic preview counts the fixture records
// the query matches (and counts a record the preview creates); the live preview shows the
// numbers as read.
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EachformPage } from './eachform-page.tsx';
import {
  PreviewRecordStore,
  createLivePreviewPageClient,
  createPreviewPageClient,
  previewPagePanel,
} from './preview-pages.ts';
import type { PreviewPageSpec, PreviewRecord } from './preview-pages.ts';
import type { ValidPanel } from './protocol.ts';
import { validatePanel } from './validate.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const job = (id: string, region: string, status: string, quoteCents?: number): PreviewRecord => ({
  id,
  version: 1,
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-01T09:00:00.000Z',
  updatedBy: 'sample-dispatcher',
  body: quoteCents === undefined ? { region, status } : { region, status, quoteCents },
});

const OVERVIEW: PreviewPageSpec = {
  id: 'jobs-overview',
  slug: 'jobs-overview',
  title: 'Jobs overview',
  tree: {
    protocol: 1,
    data: {
      glance: {
        query: {
          collection: 'jobs',
          where: { region: { bind: 'slot.region' } },
          aggregate: {
            open: { op: 'count', where: { status: 'open' } },
            quoted: { op: 'sum', field: 'quoteCents', where: { status: 'open' } },
            byStatus: { op: 'count', groupBy: 'status' },
          },
        },
      },
    },
    root: {
      type: 'stack',
      children: [
        {
          type: 'summary',
          source: 'glance',
          tiles: [
            { measure: 'open', label: 'Open jobs' },
            { measure: 'quoted', label: 'Quoted value', format: 'money', currency: 'USD' },
          ],
          groups: [{ measure: 'byStatus', label: 'Jobs by status' }],
        },
        {
          type: 'form',
          id: 'add',
          submit: {
            createRecord: {
              collection: 'jobs',
              set: { region: { bind: 'slot.region' }, status: 'open' },
            },
          },
          children: [{ type: 'input', name: 'title', label: 'Title', inputType: 'text' }],
          submitLabel: 'Add job',
        },
      ],
    },
  },
};

const store = (): PreviewRecordStore =>
  new PreviewRecordStore({
    jobs: [
      job('j1', 'north', 'open', 120_000),
      job('j2', 'north', 'open', 300_000),
      job('j3', 'north', 'done', 50_000),
      job('j4', 'south', 'open', 999_999),
    ],
  });

const tileValue = (label: string): string | null | undefined =>
  screen.getByText(label).closest('.eachform-summary__tile')?.querySelector('dd')?.textContent;

describe('summary preview', () => {
  it('counts the fixture records the query matches, with no cap', () => {
    const panel = previewPagePanel('jobs', OVERVIEW, store(), {}, { region: 'north' });
    expect(panel).toMatchObject({
      data: {
        glance: {
          measures: {
            open: { value: 2 },
            quoted: { value: 420_000 },
            byStatus: {
              value: 3,
              groups: [
                { key: 'open', value: 2 },
                { key: 'done', value: 1 },
              ],
              otherGroups: 0,
              otherValue: 0,
            },
          },
          truncated: false,
        },
      },
    });
    expect(validatePanel(panel).ok).toBe(true);
  });

  it('leaves the value empty for a malformed aggregate, so the page does not render', () => {
    const broken: PreviewPageSpec = {
      ...OVERVIEW,
      tree: {
        protocol: 1,
        data: { glance: { query: { collection: 'jobs', aggregate: 1 } } },
        root: { type: 'text', value: 'Jobs' },
      },
    };
    const panel = previewPagePanel('jobs', broken, store(), {}, { region: 'north' });
    expect(panel).toMatchObject({ data: { glance: null } });
    expect(validatePanel(panel).ok).toBe(false);
  });

  it('renders the numbers and counts a record the preview creates', async () => {
    const transport = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', transport);
    const records = store();
    const client = createPreviewPageClient({
      feature: 'jobs',
      pages: [OVERVIEW],
      store: records,
      resources: {},
    });
    const pageContext = { region: 'north' };
    render(
      <EachformPage
        page={{
          slug: OVERVIEW.slug,
          title: OVERVIEW.title,
          panel: previewPagePanel('jobs', OVERVIEW, records, {}, pageContext),
        }}
        pageContext={pageContext}
        surface="custom.page"
        client={client}
      />,
    );
    expect(tileValue('Open jobs')).toBe('2');
    expect(tileValue('Quoted value')).toBe('$4,200.00');
    const list = screen.getByRole('list', { name: 'Jobs by status' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((row) => row.textContent),
    ).toEqual(['Open2', 'Done1']);

    await userEvent.type(screen.getByLabelText('Title'), 'Boiler service');
    await userEvent.click(screen.getByRole('button', { name: 'Add job' }));
    await waitFor(() => expect(tileValue('Open jobs')).toBe('3'));
    expect(transport).not.toHaveBeenCalled();
  });

  it('keeps live numbers as read, whatever the preview overlay holds', async () => {
    const live = previewPagePanel('jobs', OVERVIEW, store(), {}, { region: 'north' });
    const read = validatePanel(live);
    if (!read.ok) throw new Error('fixture is invalid');
    const glance = read.value.data['glance'];
    const truncated: ValidPanel = {
      ...read.value,
      data: { glance: { measures: glance?.['measures'] ?? null, truncated: true } },
    };
    const client = createLivePreviewPageClient({ read: () => Promise.resolve(truncated) });
    const page = await client.fetchPage?.({
      surface: 'custom.page',
      slug: OVERVIEW.slug,
      pageContext: { region: 'north' },
    });
    expect(page?.data['glance']).toEqual(truncated.data['glance']);
  });
});

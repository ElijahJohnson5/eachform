// Preview in place (E4): a draft override in this tab replaces the installed page under a
// ribbon; without one (or once cleared) the installed page shows, and default list rows put an
// item's links at the row's end.

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EachformBrowserClient } from './client-types.ts';
import { draftOverride } from './draft-override.ts';
import { EachformPage } from './eachform-page.tsx';
import type { ValidPanel } from './protocol.ts';
import { validatePanel } from './validate.ts';

afterEach(() => {
  cleanup();
  act(() => draftOverride.clear());
});

function panel(text: string): ValidPanel {
  const result = validatePanel({
    feature: 'loaner-tools',
    panelId: 'tool-loans',
    diagnosticId: 'b'.repeat(32),
    tree: { protocol: 1, data: {}, root: { type: 'text', value: text } },
    data: {},
  });
  if (!result.ok) throw new Error(result.message);
  return result.value;
}

type FetchPage = NonNullable<EachformBrowserClient['fetchPage']>;

function draftClient(): EachformBrowserClient & { fetchPage: ReturnType<typeof vi.fn<FetchPage>> } {
  return {
    fetchSlot: () => Promise.resolve({ panels: [] }),
    fetchPage: vi.fn<FetchPage>(() => Promise.resolve(panel('The draft page'))),
  };
}

const INSTALLED = { slug: 'tool-loans', title: 'Loaner tools', panel: panel('The installed page') };

describe('draft override', () => {
  it('shows the draft under a ribbon while the override covers the page, then the installed page', async () => {
    const client = draftClient();
    render(<EachformPage page={INSTALLED} pageContext={{ jobId: 'job-1' }} />);
    expect(screen.getByText('The installed page')).toBeTruthy();

    act(() =>
      draftOverride.set({
        id: 'conversation-1',
        feature: 'loaner-tools',
        slugs: ['tool-loans'],
        label: 'Draft 2',
        note: 'Real data · nothing you do here is saved',
        client,
      }),
    );
    const region = await screen.findByRole('region', { name: /Previewing draft/ });
    await waitFor(() => expect(within(region).getByText('The draft page')).toBeTruthy());
    expect(within(region).getByText('Draft 2')).toBeTruthy();
    expect(within(region).getByText('Real data · nothing you do here is saved')).toBeTruthy();
    expect(screen.queryByText('The installed page')).toBeNull();
    expect(client.fetchPage).toHaveBeenCalledWith(
      { surface: 'custom.page', slug: 'tool-loans', pageContext: { jobId: 'job-1' } },
      expect.anything(),
    );

    // Another Studio's clear leaves it; the owner's clear removes it.
    act(() => draftOverride.clear('conversation-2'));
    expect(screen.getByRole('region', { name: /Previewing draft/ })).toBeTruthy();
    act(() => draftOverride.clear('conversation-1'));
    expect(screen.queryByRole('region', { name: /Previewing draft/ })).toBeNull();
    expect(screen.getByText('The installed page')).toBeTruthy();
  });

  it('leaves pages the draft does not have, and pages with their own client', () => {
    act(() =>
      draftOverride.set({
        id: 'conversation-1',
        feature: 'loaner-tools',
        slugs: ['job-tool-loans'],
        label: 'Draft 2',
        note: 'Sample data',
        client: draftClient(),
      }),
    );
    render(<EachformPage page={INSTALLED} />);
    expect(screen.getByText('The installed page')).toBeTruthy();
    cleanup();
    act(() =>
      draftOverride.set({
        id: 'conversation-1',
        feature: 'loaner-tools',
        slugs: ['tool-loans'],
        label: 'Draft 2',
        note: 'Sample data',
        client: draftClient(),
      }),
    );
    render(<EachformPage page={INSTALLED} client={draftClient()} />);
    expect(screen.getByText('The installed page')).toBeTruthy();
    expect(screen.queryByRole('region', { name: /Previewing draft/ })).toBeNull();
  });

  it('says so when the draft does not show the page, rather than showing the installed one', async () => {
    const client: EachformBrowserClient = {
      fetchSlot: () => Promise.resolve({ panels: [] }),
      fetchPage: () => Promise.resolve(null),
    };
    act(() =>
      draftOverride.set({
        id: 'c',
        feature: 'loaner-tools',
        slugs: ['tool-loans'],
        label: 'Draft 2',
        note: 'Sample data',
        client,
      }),
    );
    render(<EachformPage page={INSTALLED} />);
    expect(await screen.findByText('The draft doesn’t show this page here.')).toBeTruthy();
    expect(screen.queryByText('The installed page')).toBeNull();
  });
});

describe('list rows', () => {
  it('puts an item’s trailing links at the end of the row', () => {
    const result = validatePanel({
      feature: 'loaner-tools',
      panelId: 'tool-loans',
      diagnosticId: 'c'.repeat(32),
      tree: {
        protocol: 1,
        data: {},
        root: {
          type: 'list',
          items: { bind: 'slot.jobs' },
          item: {
            type: 'stack',
            gap: 'sm',
            children: [
              { type: 'keyValue', items: [{ label: 'Job', value: { bind: 'item.title' } }] },
              {
                type: 'link',
                page: 'job-tool-loans',
                label: 'Tools on loan',
                context: { jobId: { bind: 'item.id' } },
              },
            ],
          },
        },
      },
      data: {},
    });
    if (!result.ok) throw new Error(result.message);
    render(
      <EachformPage
        page={{ slug: 'tool-loans', title: 'Loaner tools', panel: result.value }}
        pageContext={{ jobs: [{ id: 'j1', title: 'Inverter swap' }] }}
      />,
    );
    const row = screen.getByRole('listitem');
    expect(row.className).toContain('eachform-list__item--actions');
    const actions = row.querySelector('.eachform-list__actions');
    expect(actions?.textContent).toBe('Tools on loan');
    expect(row.querySelector('.eachform-list__content')?.textContent).toContain('Inverter swap');
  });
});

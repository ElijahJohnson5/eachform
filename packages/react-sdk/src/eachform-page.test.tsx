import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PanelProps } from './components.tsx';
import { EachformPage } from './eachform-page.tsx';
import type { EachformErrorEvent } from './events.ts';
import { DIAGNOSTIC_ID } from './test-fixtures.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const LIST_TREE = {
  protocol: 1,
  data: { view: { resource: 'jobs.list', input: { status: 'scheduled' } } },
  root: {
    type: 'list',
    items: { bind: 'data.view.items' },
    item: {
      type: 'keyValue',
      items: [
        { label: 'Job', value: { bind: 'item.title' } },
        { label: 'Customer', value: { bind: 'item.customerName' } },
      ],
    },
  },
};

function page(tree: unknown = LIST_TREE, data?: unknown) {
  return {
    slug: 'open-jobs',
    title: 'Open jobs',
    panel: {
      feature: 'open-jobs',
      panelId: 'open-jobs',
      diagnosticId: DIAGNOSTIC_ID,
      tree,
      data: data ?? {
        view: {
          items: [
            { id: 'job_1', title: 'Install rooftop panels', customerName: 'Acme' },
            { id: 'job_2', title: 'Replace inverter', customerName: 'Globex' },
          ],
        },
      },
    },
  };
}

function Card({ feature, panelId, children }: PanelProps): ReactNode {
  return (
    <section data-testid="card" data-feature={feature} data-panel={panelId}>
      {children}
    </section>
  );
}

describe('EachformPage', () => {
  it('renders a server-resolved page through the host components, without fetching', () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal('fetch', fetch);
    render(<EachformPage page={page()} components={{ Panel: Card }} />);
    expect(screen.getByText('Install rooftop panels')).toBeDefined();
    expect(screen.getByText('Globex')).toBeDefined();
    const card = screen.getByTestId('card');
    expect(card.dataset['feature']).toBe('open-jobs');
    expect(card.dataset['panel']).toBe('open-jobs');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('binds the page context through slot.* like a slot', () => {
    const tree = {
      protocol: 1,
      data: {},
      root: { type: 'text', value: { bind: 'slot.jobId' } },
    };
    render(<EachformPage page={page(tree, {})} pageContext={{ jobId: 'job_42' }} />);
    expect(screen.getByText('job_42')).toBeDefined();
  });

  it('refuses an invalid panel with the fallback and reports it', () => {
    const events: EachformErrorEvent[] = [];
    const bad = page({ protocol: 1, data: {}, root: { type: 'script', src: 'x' } }, {});
    render(<EachformPage page={bad} onError={(event) => events.push(event)} />);
    expect(screen.queryByText('Install rooftop panels')).toBeNull();
    expect(events[0]).toMatchObject({ kind: 'invalid_panel', slot: 'page:open-jobs' });
    expect(JSON.stringify(events)).not.toContain('Acme');
  });

  it('refuses buttons on a page', () => {
    const events: EachformErrorEvent[] = [];
    const tree = {
      protocol: 1,
      data: {},
      root: {
        type: 'stack',
        children: [{ type: 'button', id: 'go', label: 'Go', action: 'jobs.complete', input: {} }],
      },
    };
    render(
      <EachformPage
        page={page(tree, {})}
        panelErrors="hide"
        onError={(event) => events.push(event)}
      />,
    );
    expect(screen.queryByRole('button')).toBeNull();
    expect(events[0]?.message).toContain('page trees cannot have buttons');
  });
});

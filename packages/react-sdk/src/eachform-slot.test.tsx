// F8: a ready client component with serializable props (no host-written 'use client' wrapper).
// F9: a per-panel wrapper host component.
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PanelProps } from './components.tsx';
import { EachformSlot } from './eachform-slot.tsx';
import { FeatureSlot } from './feature-slot.tsx';
import { EachformProvider } from './provider.tsx';
import { panel } from './test-fixtures.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Stubs the global fetch with a slot route answering `panels`. */
function stubRoute(panels: unknown[]) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ panels }, { headers: { 'content-type': 'application/json' } }),
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function Card({ feature, panelId, children }: PanelProps): ReactNode {
  return (
    <section data-testid="card" data-feature={feature} data-panel={panelId}>
      {children}
    </section>
  );
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('EachformSlot', () => {
  it('needs only serializable props: it creates its own client for the endpoint', async () => {
    const fetch = stubRoute([panel()]);
    render(
      <EachformSlot
        name="job.details.sidebar"
        context={{ jobId: 'job_123' }}
        endpoint="/custom/slots"
        onError={() => undefined}
      />,
    );
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe('/custom/slots');
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    expect(new Headers(init?.headers).get('x-eachform-request')).toBe('1');
    expect(screen.getByText('Installation compliance')).toBeDefined();
  });

  it('defaults to /api/eachform/slots', async () => {
    const fetch = stubRoute([]);
    render(<EachformSlot name="job.details.sidebar" context={{ jobId: 'job_123' }} />);
    await settle();
    expect(fetch.mock.calls[0]?.[0]).toBe('/api/eachform/slots');
  });

  it('refuses an endpoint that is not a same-origin path', () => {
    stubRoute([]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() =>
      render(<EachformSlot name="job.details.sidebar" endpoint="https://evil.example/slots" />),
    ).toThrow(/same-origin path/);
    errors.mockRestore();
  });
});

describe('Panel wrapper', () => {
  it('wraps every panel, and a fallback, in the host component', async () => {
    stubRoute([
      panel(),
      panel({ panelId: 'second' }),
      panel({ panelId: 'broken', tree: { protocol: 1, data: {}, root: { type: 'script' } } }),
    ]);
    render(
      <EachformSlot
        name="job.details.sidebar"
        context={{ jobId: 'job_123' }}
        components={{ Panel: Card }}
        onError={() => undefined}
      />,
    );
    await settle();
    const cards = screen.getAllByTestId('card');
    expect(cards.map((card) => card.dataset['panel'])).toEqual([
      'inspection-panel',
      'second',
      'broken',
    ]);
    expect(cards[2]?.textContent).toContain('could not be displayed');
  });

  it('adds no element by default, and nothing for a hidden invalid panel', async () => {
    stubRoute([panel({ panelId: 'broken', tree: { protocol: 1, data: {}, root: {} } })]);
    const { container } = render(
      <EachformProvider components={{ Panel: Card }} panelErrors="hide" onError={() => undefined}>
        <FeatureSlot name="job.details.sidebar" />
      </EachformProvider>,
    );
    await settle();
    expect(container.innerHTML).toBe('');
  });
});

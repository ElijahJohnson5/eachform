import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConsoleEachform, ConsoleSlot } from './console-slot.tsx';

// The page's shared props: what `HandleInertiaRequests` shares on an organization's page.
const shared: { eachform: { slotEndpoint: string } | null } = { eachform: null };

vi.mock('@inertiajs/react', () => ({
  usePage: () => ({ props: shared }),
  Link: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

const ENDPOINT = '/api/eachform/orgs/acme/slots';

const panel = {
  feature: 'console-release-checklist',
  panelId: 'sidebar',
  diagnosticId: 'b'.repeat(32),
  tree: {
    protocol: 1,
    data: {},
    root: {
      type: 'stack',
      children: [
        { type: 'text', value: 'Release checklist', tone: 'strong' },
        { type: 'badge', value: 'Ready', tone: 'success' },
        {
          type: 'keyValue',
          items: [
            { label: 'Owner', value: 'Platform team' },
            { label: 'Last run', value: '' },
          ],
        },
        { type: 'alert', tone: 'warning', title: 'One step left', body: 'Tag the release.' },
      ],
    },
  },
  data: {},
};

function respond(status: number, body: unknown) {
  return vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );
}

function page() {
  return render(
    <ConsoleEachform>
      <h1>Billing</h1>
      <ConsoleSlot
        name="feature.details.sidebar"
        context={{ app: 'fieldservice', feature: 'billing' }}
      />
    </ConsoleEachform>,
  );
}

beforeEach(() => {
  shared.eachform = null;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ConsoleSlot', () => {
  it('renders nothing and asks nothing while Console features are off', () => {
    const fetch = respond(200, { panels: [panel] });
    vi.stubGlobal('fetch', fetch);
    page();
    expect(screen.getByRole('heading', { name: 'Billing' })).toBeTruthy();
    expect(screen.queryByTestId('slot-feature.details.sidebar')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('renders a feature panel in the Console look, signed with its feature', async () => {
    shared.eachform = { slotEndpoint: ENDPOINT };
    const fetch = respond(200, { panels: [panel] });
    vi.stubGlobal('fetch', fetch);
    page();

    expect(await screen.findByText('Release checklist')).toBeTruthy();
    expect(screen.getByText('Ready').getAttribute('data-slot')).toBe('badge');
    expect(screen.getByText('Platform team')).toBeTruthy();
    expect(screen.getByText('Not set')).toBeTruthy();
    expect(screen.getByText('One step left')).toBeTruthy();
    expect(screen.getByText('console-release-checklist').closest('p')?.textContent).toBe(
      'Added by the feature console-release-checklist',
    );

    const [url, init] = fetch.mock.calls[0] ?? ['', {}];
    expect(url).toBe(ENDPOINT);
    expect(new Headers(init.headers).get('x-eachform-request')).toBe('1');
    expect(typeof init.body).toBe('string');
    expect(JSON.parse(typeof init.body === 'string' ? init.body : '')).toEqual({
      slot: 'feature.details.sidebar',
      slotContext: { app: 'fieldservice', feature: 'billing' },
    });
  });

  it('keeps the page as it is when the route fails', async () => {
    shared.eachform = { slotEndpoint: ENDPOINT };
    const fetch = respond(503, { error: 'unavailable', diagnosticId: 'a'.repeat(32) });
    vi.stubGlobal('fetch', fetch);
    page();
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.getByRole('heading', { name: 'Billing' })).toBeTruthy();
    expect(screen.queryByText('Release checklist')).toBeNull();
    expect(screen.queryByText(/could not be shown/)).toBeNull();
  });
});

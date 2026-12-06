// Preview in place for panels (Studio "Add something here"): while the tab's draft override has a
// panel for a slot, the slot shows it under the ribbon in place of the feature's installed panel,
// read through the override's client with the slot context; other features' panels stay.

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EachformBrowserClient } from './client-types.ts';
import { draftOverride } from './draft-override.ts';
import { FeatureSlot } from './feature-slot.tsx';
import type { ValidPanel } from './protocol.ts';
import { EachformProvider } from './provider.tsx';
import { validatePanel } from './validate.ts';

afterEach(() => {
  cleanup();
  act(() => draftOverride.clear());
});

function panel(feature: string, text: string): ValidPanel {
  const result = validatePanel({
    feature,
    panelId: 'panel',
    diagnosticId: 'c'.repeat(32),
    tree: { protocol: 1, data: {}, root: { type: 'text', value: text } },
    data: {},
  });
  if (!result.ok) throw new Error(result.message);
  return result.value;
}

type FetchPage = NonNullable<EachformBrowserClient['fetchPage']>;

const host: EachformBrowserClient = {
  fetchSlot: () =>
    Promise.resolve({
      panels: [panel('job-kit', 'Installed kit'), panel('installation-compliance', 'Checklist')],
    }),
};

function draftClient(): EachformBrowserClient & { fetchPage: ReturnType<typeof vi.fn<FetchPage>> } {
  return {
    fetchSlot: () => Promise.resolve({ panels: [] }),
    fetchPage: vi.fn<FetchPage>(() => Promise.resolve(panel('job-kit', 'Draft kit'))),
  };
}

function Job(): React.ReactNode {
  return (
    <EachformProvider client={host} onError={() => undefined}>
      <FeatureSlot name="job.details.sidebar" context={{ jobId: 'job-1' }} />
    </EachformProvider>
  );
}

describe('a draft panel in a slot', () => {
  it('replaces the feature’s installed panel under the ribbon, keeping the others', async () => {
    render(<Job />);
    await screen.findByText('Installed kit');
    const client = draftClient();
    act(() =>
      draftOverride.set({
        id: 'conversation-1',
        feature: 'job-kit',
        slugs: ['add-kit'],
        slots: { 'job.details.sidebar': 'job-kit' },
        label: 'Not saved yet',
        note: 'Real data · nothing you do here is saved',
        client,
      }),
    );
    const region = await screen.findByRole('region', { name: /Previewing draft/ });
    await waitFor(() => expect(within(region).getByText('Draft kit')).toBeTruthy());
    expect(screen.queryByText('Installed kit')).toBeNull();
    expect(screen.getByText('Checklist')).toBeTruthy();
    expect(client.fetchPage).toHaveBeenCalledWith(
      { surface: 'job.details.sidebar', slug: 'job-kit', pageContext: { jobId: 'job-1' } },
      expect.anything(),
    );

    act(() => draftOverride.clear('conversation-1'));
    expect(screen.queryByRole('region', { name: /Previewing draft/ })).toBeNull();
    expect(screen.getByText('Installed kit')).toBeTruthy();
  });

  it('leaves slots the draft has no panel for', async () => {
    act(() =>
      draftOverride.set({
        id: 'conversation-1',
        feature: 'job-kit',
        slugs: ['job-kit'],
        label: 'Draft 1',
        note: 'Sample data',
        client: draftClient(),
      }),
    );
    render(<Job />);
    await screen.findByText('Installed kit');
    expect(screen.queryByRole('region', { name: /Previewing draft/ })).toBeNull();
  });
});

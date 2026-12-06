// @vitest-environment jsdom

import { draftOverride } from '@eachform/react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EachformStudioDrawer, StudioLauncher } from './drawer.tsx';
import { drawerStore } from './store.ts';
import { BOOTSTRAP, connectedRoutes, conversationView, stubRelay } from './test-relay.ts';
import type { RelayCall } from './test-relay.ts';

// "Rearrange this page" (ADR-0031): Customize on a host screen with a region, then Rearrange on its
// Home, opens Studio's region editor
// for one of its regions. The admin arranges the cards by keyboard or drag, the page behind
// previews it in place, and Save layout sends one replaceRegion batch.

const CONVERSATION = '0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b';
const BASE = `authoring/conversations/${CONVERSATION}`;
const REGION = 'job.details.main';

const REGIONS = [
  {
    name: REGION,
    label: 'The job page',
    blocks: [
      { block: 'jobSummary', label: 'Summary' },
      { block: 'jobPhotos', label: 'Photos' },
      { block: 'jobChecklist', label: 'Checklist' },
    ],
    layout: null,
    panels: [
      {
        id: 'equipment',
        title: 'Equipment',
        view: { id: 'equipment', kind: 'list', collection: 'equipment', title: 'Equipment' },
      },
    ],
  },
];

function withRegions(): unknown {
  const view = conversationView();
  if (typeof view !== 'object' || view === null) throw new Error('fixture');
  return { ...view, regions: REGIONS };
}

function remember(choice: boolean) {
  localStorage.setItem(
    'eachform.studio.conversations',
    JSON.stringify({
      [`${BOOTSTRAP.instance}:equipment-management`]: { id: CONVERSATION, base: 'sha256:aaaa' },
    }),
  );
  if (choice) {
    localStorage.setItem(
      'eachform.studio.regions',
      JSON.stringify({ [`${BOOTSTRAP.instance}:${REGION}`]: 'equipment-management' }),
    );
  }
}

function Host() {
  return (
    <>
      <StudioLauncher
        surface="job.details.sidebar"
        page="job page"
        region={REGION}
        context={{ jobId: 'job_1' }}
      />
      <EachformStudioDrawer provider="FieldOps" />
    </>
  );
}

let calls: RelayCall[] = [];
beforeEach(() => {
  localStorage.clear();
  calls = stubRelay(
    connectedRoutes({
      [`GET ${BASE}`]: { body: withRegions() },
      [`POST ${BASE}/ops`]: { status: 201, body: withRegions() },
    }),
  );
});
afterEach(() => {
  cleanup();
  act(() => drawerStore.close());
  vi.unstubAllGlobals();
});

/** Customize on the job page, then Rearrange on its Home. */
async function openRearrange(user = userEvent.setup()): Promise<void> {
  await user.click(screen.getByRole('button', { name: 'Customize' }));
  const card = await screen.findByTestId('studio-rearrange');
  await user.click(within(card).getByRole('button', { name: 'Rearrange' }));
}

/**
 * The region editor, once Studio has moved focus to its heading (a frame after it navigates):
 * a test that focuses a card's handle earlier would lose that focus to the heading.
 */
async function regionEditor(): Promise<HTMLElement> {
  const found = await screen.findByTestId('region-editor');
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  return found;
}

const cards = () =>
  screen.getAllByTestId('region-card').map((card) => card.getAttribute('data-card'));

describe('rearranging a region', () => {
  it('asks which customization keeps the layout, then remembers it', async () => {
    remember(false);
    render(<Host />);
    await openRearrange();
    const start = await screen.findByTestId('region-start');
    const group = within(start).getByRole('group', { name: 'Keep the layout with' });
    expect(within(group).getByRole('radio', { name: 'Equipment management' })).toHaveProperty(
      'checked',
      true,
    );
    await userEvent.click(within(start).getByRole('button', { name: 'Start arranging' }));
    await screen.findByTestId('region-editor');
    expect(localStorage.getItem('eachform.studio.regions')).toContain('equipment-management');
  });

  it('moves a card with the keyboard, hides one, and saves one replaceRegion batch', async () => {
    remember(true);
    render(<Host />);
    const user = userEvent.setup();
    await openRearrange(user);
    await regionEditor();
    expect(screen.getByRole('heading', { name: 'Rearrange the job page' })).toBeDefined();
    expect(cards()).toEqual(['block:jobSummary', 'block:jobPhotos', 'block:jobChecklist']);

    const handle = screen.getByRole('button', { name: /^Move Checklist/ });
    handle.focus();
    await user.keyboard(' ');
    expect(screen.getByTestId('region-announce').textContent).toContain('Checklist picked up');
    await user.keyboard('{ArrowUp}{ArrowUp} ');
    expect(cards()).toEqual(['block:jobChecklist', 'block:jobSummary', 'block:jobPhotos']);
    expect(screen.getByTestId('region-announce').textContent).toContain('Checklist dropped');

    // The list goes beside the selected card.
    await user.click(screen.getByRole('button', { name: 'Checklist' }));
    await user.click(screen.getByRole('button', { name: 'Beside Checklist' }));
    await user.click(screen.getByRole('button', { name: 'Hide Summary' }));
    expect(cards()).toEqual(['block:jobChecklist', 'view:equipment', 'block:jobPhotos']);
    expect(within(screen.getByTestId('region-hidden')).getByText('Summary')).toBeDefined();
    expect(screen.getByTestId('region-state').textContent).toBe('Not saved yet');

    // The page behind previews the arrangement in place.
    const shown = draftOverride.get()?.regions?.[REGION]?.tree;
    expect(JSON.stringify(shown?.root)).toContain('"columns"');

    await user.click(screen.getByTestId('region-save'));
    await waitFor(() =>
      expect(calls.filter((call) => call.path === `${BASE}/ops`)).toHaveLength(1),
    );
    const body = calls.find((call) => call.path === `${BASE}/ops`)?.body;
    expect(body).toMatchObject({
      ops: {
        opsVersion: 1,
        ops: [
          {
            op: 'replaceRegion',
            region: REGION,
            definition: {
              layout: [
                { cells: [{ block: 'jobChecklist' }, { view: 'equipment' }] },
                { cells: [{ block: 'jobPhotos' }] },
              ],
            },
          },
        ],
      },
    });
  });

  it('puts a card back with Escape', async () => {
    remember(true);
    render(<Host />);
    const user = userEvent.setup();
    await openRearrange(user);
    await regionEditor();
    screen.getByRole('button', { name: /^Move Photos/ }).focus();
    await user.keyboard(' ');
    await user.keyboard('{ArrowDown}');
    expect(cards()).toEqual(['block:jobSummary', 'block:jobChecklist', 'block:jobPhotos']);
    await user.keyboard('{Escape}');
    expect(cards()).toEqual(['block:jobSummary', 'block:jobPhotos', 'block:jobChecklist']);
    expect(screen.getByTestId('region-announce').textContent).toBe('Photos put back.');
  });

  it('says why Studio did not save the layout, beside it, and keeps the arrangement to fix', async () => {
    const refusal =
      'Studio couldn’t make that change. The layout shows the same card twice. Your draft is unchanged.';
    calls = stubRelay(
      connectedRoutes({
        [`GET ${BASE}`]: { body: withRegions() },
        [`POST ${BASE}/ops`]: { status: 409, body: { code: 'edit_refused', message: refusal } },
      }),
    );
    remember(true);
    render(<Host />);
    const user = userEvent.setup();
    await openRearrange(user);
    await regionEditor();
    // Nothing to say before a save.
    expect(screen.queryByTestId('region-refused')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Hide Summary' }));
    await user.click(screen.getByTestId('region-save'));
    const refused = await screen.findByTestId('region-refused');
    expect(refused.getAttribute('role')).toBe('alert');
    expect(refused.textContent).toBe(refusal);
    // Inside the layout editor, focused (Save was disabled while saving), the layout kept.
    expect(within(screen.getByTestId('region-editor')).getByTestId('region-refused')).toBe(refused);
    expect(document.activeElement).toBe(refused);
    expect(cards()).toEqual(['block:jobPhotos', 'block:jobChecklist']);
    expect(screen.getByTestId('region-state').textContent).toBe('Not saved yet');
    expect(screen.getByTestId('region-announce').textContent).not.toContain('Saved.');
    // Back to the saved layout: nothing left to explain.
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByTestId('region-refused')).toBeNull();
  });

  it('says a lost connection saved nothing, and offers the latest draft after another window changed it', async () => {
    let answer: 'offline' | 'conflict' = 'offline';
    calls = stubRelay(
      connectedRoutes({
        [`GET ${BASE}`]: { body: withRegions() },
        [`POST ${BASE}/ops`]: () => {
          if (answer === 'offline') throw new TypeError('Failed to fetch');
          return {
            status: 409,
            body: {
              code: 'edit_conflict',
              message: 'The draft changed in another window. Your edit was not saved.',
            },
          };
        },
      }),
    );
    remember(true);
    render(<Host />);
    const user = userEvent.setup();
    await openRearrange(user);
    await screen.findByTestId('region-editor');
    await user.click(screen.getByRole('button', { name: 'Hide Photos' }));
    await user.click(screen.getByTestId('region-save'));
    expect((await screen.findByTestId('region-refused')).textContent).toBe(
      'Studio can’t reach the service right now. Nothing was saved: try again in a moment.',
    );
    expect(cards()).toEqual(['block:jobSummary', 'block:jobChecklist']);

    answer = 'conflict';
    await user.click(screen.getByTestId('region-save'));
    await waitFor(() =>
      expect(screen.getByTestId('region-refused').textContent).toContain(
        'The draft changed in another window. Your edit was not saved.',
      ),
    );
    const reads = () => calls.filter((call) => call.method === 'GET' && call.path === BASE).length;
    const before = reads();
    await user.click(screen.getByRole('button', { name: 'Load the latest draft' }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });
});

// @vitest-environment jsdom

// A publisher who may not draft (D8): saved drafts on Home, opened read only, checked and
// published; no prompt, no Change, no conversation, no edits.

import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { savedLine } from './saved-drafts.tsx';
import { EachformStudio } from './studio.tsx';
import { BOOTSTRAP, connectedRoutes, conversationView, stubRelay } from './test-relay.ts';
import type { SavedDraft } from './types.ts';

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ID = '0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b';
const PUBLISHER = { ...BOOTSTRAP, canDraft: false, authoring: { features: null, blank: true } };
const SAVED: SavedDraft = {
  conversation: ID,
  feature: 'equipment-management',
  name: null,
  draftVersion: 1,
  savedAt: '2026-12-06T09:30:00.123456Z',
  yours: false,
};
const READY_BUILD = {
  id: 'build_1',
  draftVersion: 1,
  state: 'ready',
  artifactDigest: 'sha256:dddd',
  offer: 'offer_7',
  code: null,
  reason: null,
  publication: null,
};
const PREVIEW = {
  offer: {
    id: 'offer_7',
    feature: 'equipment-management',
    version: '1.1.0',
    artifactDigest: 'sha256:dddd',
    manifestDigest: 'sha256:m',
    reportDigest: 'sha256:r',
  },
  pages: [],
  fixtures: { pageContext: {}, resources: {}, records: {}, samples: [] },
  review: {
    feature: 'equipment-management',
    version: '1.1.0',
    description: null,
    pages: [],
    collections: [],
    permissions: [],
    hostDecides: true,
  },
  active: { version: '1.0.0', artifactDigest: 'sha256:aaaa' },
  changes: [{ kind: 'page_added', subject: 'out-of-service', before: null, after: null }],
  binding: { digest: 'sha256:binding', document: {} },
  problem: null,
};

function publisherRoutes(drafts: readonly SavedDraft[] = [SAVED]) {
  return connectedRoutes({
    'GET capabilities': { body: PUBLISHER },
    'GET authoring/conversations': { body: { drafts } },
    [`GET authoring/conversations/${ID}`]: { body: conversationView() },
  });
}

async function openSaved(): Promise<void> {
  await userEvent.click(
    await screen.findByRole('button', { name: 'Open the Equipment management draft' }),
  );
  await screen.findByTestId('draft-review-note');
}

describe('saved drafts for a publisher who may not draft', () => {
  it('says which draft, when it was saved and only whether it is yours', () => {
    expect(savedLine(SAVED)).toBe('Draft 1, saved on Dec 6, 2026 by a teammate.');
    expect(savedLine({ ...SAVED, yours: true, savedAt: 'later' })).toBe('Draft 1, saved by you.');
  });

  it('lists what teammates saved on Home, first, with no prompt and no Change', async () => {
    const calls = stubRelay(publisherRoutes());
    render(<EachformStudio provider="Northwind" />);
    const row = await screen.findByTestId(`saved-draft-${ID}`);
    expect(within(row).getByRole('heading', { name: 'Equipment management' })).toBeDefined();
    expect(within(row).getByText('Draft 1, saved on Dec 6, 2026 by a teammate.')).toBeDefined();
    expect(screen.queryByTestId('studio-prompt')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Change / })).toBeNull();
    // The drafts come first and take focus on Home.
    expect(
      screen
        .getByRole('heading', { name: 'Drafts waiting to be published' })
        .hasAttribute('data-screen-heading'),
    ).toBe(true);
    // Only the list: nothing starts or continues a conversation.
    expect(
      calls.filter((call) => call.path.startsWith('authoring/')).map((call) => call.path),
    ).toEqual(['authoring/conversations']);
  });

  it('says so when nothing is waiting', async () => {
    stubRelay(publisherRoutes([]));
    render(<EachformStudio provider="Northwind" />);
    expect(
      await screen.findByText(
        'No drafts are waiting. When a teammate saves one, it shows here for you to publish.',
      ),
    ).toBeDefined();
  });

  it('is not shown to someone who drafts, or to someone who may not publish', async () => {
    for (const bootstrap of [BOOTSTRAP, { ...PUBLISHER, canPublish: false }]) {
      const calls = stubRelay(
        connectedRoutes({
          'GET capabilities': { body: bootstrap },
          'GET authoring/conversations': { body: { drafts: [SAVED] } },
        }),
      );
      render(<EachformStudio provider="Northwind" />);
      // oxlint-disable-next-line no-await-in-loop -- one Studio at a time
      await screen.findByTestId('customization-equipment-management');
      expect(screen.queryByTestId('studio-saved-drafts')).toBeNull();
      expect(calls.some((call) => call.path === 'authoring/conversations')).toBe(false);
      cleanup();
    }
  });

  it('opens a draft read only: its changes and preview, no conversation, no edits', async () => {
    const calls = stubRelay(publisherRoutes());
    render(<EachformStudio provider="Northwind" />);
    await openSaved();
    expect(screen.getByTestId('draft-review-note').textContent).toBe(
      'Draft 1, read only. Teammates who can draft change it; you check it and publish it.',
    );
    expect(await screen.findByTestId('authoring-changes')).toBeDefined();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByTestId('authoring-edit')).toBeNull();
    expect(screen.queryByTestId('authoring-undo')).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Chat' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDefined();
    expect(calls.filter((call) => call.method === 'POST')).toEqual([]);
  });

  it('checks exactly the draft it shows, then publishes it with the binding', async () => {
    let candidates: readonly unknown[] = [];
    const calls = stubRelay({
      ...publisherRoutes(),
      [`GET authoring/conversations/${ID}`]: () => ({ body: conversationView({ candidates }) }),
      [`POST authoring/conversations/${ID}/candidates`]: () => {
        candidates = [READY_BUILD];
        return { body: conversationView({ candidates }) };
      },
      'GET offers/offer_7/preview': { body: PREVIEW },
      'POST offers/offer_7/publication': () => {
        const sent = {
          id: 'pub_1',
          kind: 'publish',
          state: 'awaiting_approval',
          version: '1.1.0',
          artifactDigest: 'sha256:dddd',
          reason: null,
          nextStep: null,
        };
        candidates = [{ ...READY_BUILD, publication: sent }];
        return { body: sent };
      },
    });
    render(<EachformStudio provider="Northwind" />);
    await openSaved();
    await userEvent.click(screen.getByRole('button', { name: 'Publish' }));
    const dialog = await screen.findByRole('dialog', { name: 'Publish to your team?' });
    expect(within(dialog).getByRole('button', { name: 'Not now' })).toBeDefined();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Publish' }));
    expect(
      await screen.findByText('Waiting for review', { selector: '[data-testid="studio-status"]' }),
    ).toBeDefined();
    expect(calls.find((call) => call.path.endsWith('/candidates'))?.body).toEqual({
      draftVersion: 1,
    });
    expect(calls.find((call) => call.path === 'offers/offer_7/publication')?.body).toEqual({
      bindingDigest: 'sha256:binding',
    });
  });

  it('says a draft changed since it was opened, and offers the latest', async () => {
    stubRelay({
      ...publisherRoutes(),
      [`POST authoring/conversations/${ID}/candidates`]: {
        status: 409,
        body: {
          code: 'stale_draft',
          message:
            'This draft changed after you opened it. Nothing was checked; review the latest draft, then publish it.',
        },
      },
    });
    render(<EachformStudio provider="Northwind" />);
    await openSaved();
    await userEvent.click(screen.getByRole('button', { name: 'Publish' }));
    const dialog = await screen.findByRole('dialog', { name: 'Publish' });
    expect((await within(dialog).findByTestId('draft-build-refused')).textContent).toContain(
      'This draft changed after you opened it.',
    );
    // Someone who may not draft closes the dialog; changing the draft is a teammate's.
    expect(within(dialog).getByRole('button', { name: 'Back to the draft' })).toBeDefined();
    expect(within(dialog).queryByRole('button', { name: 'Change the draft' })).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Back to the draft' }));
    expect(screen.getByRole('button', { name: 'Load the latest draft' })).toBeDefined();
  });
});

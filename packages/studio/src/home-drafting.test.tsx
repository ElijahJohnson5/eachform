// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readBootstrap } from './read.ts';
import { EachformStudio } from './studio.tsx';
import { BOOTSTRAP, EQUIPMENT, connectedRoutes, stubRelay } from './test-relay.ts';

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A publisher in a host whose engine drafts anything and starts new features. */
const PUBLISHER = {
  ...BOOTSTRAP,
  canDraft: false,
  authoring: { features: null, blank: true, places: ['job.details.sidebar'] },
};

describe('an author who may not draft', () => {
  it('reads canDraft, absent from an older relay as allowed', () => {
    expect(readBootstrap(BOOTSTRAP)?.canDraft).toBe(true);
    expect(readBootstrap(PUBLISHER)?.canDraft).toBe(false);
    expect(readBootstrap({ ...BOOTSTRAP, canDraft: 'no' })).toBeUndefined();
  });

  it('sees customizations and history, and no way to draft', async () => {
    const calls = stubRelay(
      connectedRoutes({
        'GET capabilities': { body: PUBLISHER },
        'GET authoring/conversations': { body: { drafts: [] } },
      }),
    );
    render(<EachformStudio provider="Northwind" />);
    const row = await screen.findByTestId('customization-equipment-management');

    expect(screen.queryByTestId('studio-prompt')).toBeNull();
    expect(screen.queryByLabelText('What do you want to change?')).toBeNull();
    expect(screen.queryByTestId('studio-start-new')).toBeNull();
    expect(within(row).queryByRole('button', { name: /^Change / })).toBeNull();
    expect(within(row).getByRole('button', { name: /^History of / })).toBeDefined();
    expect(screen.getByTestId('studio-no-drafting').textContent).toBe(
      'You can publish what teammates drafted, restore and turn off customizations here. Teammates who can draft make changes.',
    );
    // The first heading takes focus in place of the prompt: the drafts waiting to be published.
    expect(
      screen
        .getByRole('heading', { name: 'Drafts waiting to be published' })
        .hasAttribute('data-screen-heading'),
    ).toBe(true);
    // Nothing that drafts: only the saved drafts are read (`draft-review.test.tsx`).
    expect(
      calls.filter((call) => call.path.startsWith('authoring/')).map((call) => call.path),
    ).toEqual(['authoring/conversations']);
  });

  it('says who changes things when the author may neither draft nor publish', async () => {
    stubRelay(
      connectedRoutes({ 'GET capabilities': { body: { ...PUBLISHER, canPublish: false } } }),
    );
    render(<EachformStudio provider="Northwind" />);
    expect((await screen.findByTestId('studio-no-drafting')).textContent).toBe(
      'Your organization’s customizations and their history. Teammates who can draft and publish make changes.',
    );
  });

  it('shows no drafting note to someone who may draft', async () => {
    stubRelay(connectedRoutes());
    render(<EachformStudio provider="Northwind" />);
    await screen.findByLabelText('What do you want to change?');
    expect(screen.queryByTestId('studio-no-drafting')).toBeNull();
    expect(EQUIPMENT.history.length).toBeGreaterThan(0);
  });
});

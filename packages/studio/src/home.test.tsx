// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EachformStudio } from './studio.tsx';
import {
  BOOTSTRAP,
  EQUIPMENT,
  ISSUES,
  connectedRoutes,
  conversationView,
  stubRelay,
} from './test-relay.ts';
import type { FeatureState } from './types.ts';
import { StatusDetail } from './ui.tsx';

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const OWN = 'studio-tenant-01980000000070008000000000000abc';
const CONVERSATION = '0198aaaa-0000-7000-8000-00000000c0de';
const WITH_BLANK = { ...BOOTSTRAP, authoring: { features: null, blank: true } };

const LOANERS: FeatureState = {
  feature: OWN,
  name: 'Loaner tools',
  owner: 'tenant',
  origin: 'tenant',
  active: null,
  offers: [],
  requests: [],
  history: [],
};

const TEMPLATE: FeatureState = {
  ...ISSUES,
  owner: 'provider',
  origin: 'provider',
  // The control plane describes a template on its newest provider offer.
  offers: [
    {
      id: 'offer_9',
      version: '1.0.0',
      artifactDigest: 'sha256:cccc',
      origin: null,
      template: {
        description: 'Log customer issues against a job and follow them to a fix.',
        pages: ['Customer issues', 'Issue'],
        slots: ['job.detail.panel'],
        collections: ['issues'],
      },
    },
  ],
};

/** A new feature's conversation: no base, and (from the first turn) draft 1 adding a page. */
function blankView(drafted: boolean): unknown {
  const view = JSON.parse(JSON.stringify(conversationView()));
  view.conversation = {
    ...view.conversation,
    id: CONVERSATION,
    feature: OWN,
    version: drafted ? 1 : 0,
    state: drafted ? 'previewing' : 'open',
    base: null,
  };
  if (!drafted) return { ...view, turns: [], draft: null };
  view.turns[1].text = 'Drafted Loaner tools: a page listing your jobs.';
  view.draft.preview.feature = OWN;
  view.draft.changes = [
    { kind: 'page_added', subject: 'tool-loans', before: null, after: 'Loaner tools' },
  ];
  return view;
}

describe('starting something new', () => {
  it('offers nothing new when the relay does not start new features', async () => {
    stubRelay(connectedRoutes());
    render(<EachformStudio provider="FieldOps" />);
    await screen.findByLabelText('What do you want to change?');
    expect(screen.queryByRole('option', { name: 'Something new' })).toBeNull();
    expect(screen.queryByTestId('studio-start-new')).toBeNull();
  });

  it('starts a named new feature from the blank sheet and opens it by its name', async () => {
    let created = false;
    const calls = stubRelay(
      connectedRoutes({
        'GET capabilities': { body: WITH_BLANK },
        'GET features': () => ({
          body: { features: created ? [EQUIPMENT, LOANERS] : [EQUIPMENT] },
        }),
        'POST authoring/conversations': () => {
          created = true;
          return { body: blankView(false) };
        },
        [`POST authoring/conversations/${CONVERSATION}/turns`]: { body: blankView(true) },
      }),
    );
    render(<EachformStudio provider="FieldOps" />);
    const card = await screen.findByTestId('studio-start-new');
    await userEvent.click(within(card).getByRole('button', { name: 'Describe what you need' }));

    // The prompt now writes a new feature, and has focus.
    const prompt = screen.getByLabelText('What should your new feature do?');
    expect(document.activeElement).toBe(prompt);
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'In' }).value).toBe(
      ':something-new',
    );
    await userEvent.type(prompt, 'Track loaner tools on each job');
    await userEvent.type(screen.getByLabelText('Called'), '  Loaner tools ');
    await userEvent.click(screen.getByRole('button', { name: 'Start' }));

    expect(
      await screen.findByText('Drafted Loaner tools: a page listing your jobs.'),
    ).toBeDefined();
    expect(await screen.findByRole('heading', { name: 'Loaner tools' })).toBeDefined();
    const start = calls.find(
      (call) => call.method === 'POST' && call.path === 'authoring/conversations',
    );
    expect(start?.body).toEqual({ start: 'blank', name: 'Loaner tools' });
    const turn = calls.find((call) => call.path.endsWith('/turns'));
    expect(turn?.body).toEqual({
      message: 'Track loaner tools on each job',
      expectedVersion: 0,
      turnId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(screen.getByTestId('studio-status').textContent).toBe('Draft');
    // Remembered under the new feature's id, so Home offers to continue it.
    expect(JSON.parse(localStorage.getItem('eachform.studio.conversations') ?? '{}')).toEqual({
      [`${BOOTSTRAP.instance}:${OWN}`]: { id: CONVERSATION, base: null },
    });
  });

  it('shows an empty sheet, not a preview, before the first draft', async () => {
    stubRelay(
      connectedRoutes({
        'GET capabilities': { body: WITH_BLANK },
        'POST authoring/conversations': { body: blankView(false) },
      }),
    );
    render(<EachformStudio provider="FieldOps" />);
    const select = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'In' });
    await userEvent.selectOptions(select, 'Something new');
    // Picked from the menu, without a name: Studio names it later.
    await userEvent.type(screen.getByLabelText('What should your new feature do?'), 'Loaner tools');
    await userEvent.click(screen.getByRole('button', { name: 'Start' }));
    await screen.findByTestId('authoring-preview-empty');
    expect(screen.getByTestId('authoring-base').textContent).toContain('A new feature of your own');
  });
});

describe('the organization’s own features and templates on Home', () => {
  it('says who made each feature, and what a template adds', async () => {
    const used: FeatureState = { ...EQUIPMENT, origin: 'template', owner: 'provider' };
    stubRelay(
      connectedRoutes({
        'GET capabilities': { body: WITH_BLANK },
        'GET features': { body: { features: [used, LOANERS, TEMPLATE] } },
      }),
    );
    render(<EachformStudio provider="FieldOps" />);
    const own = await screen.findByTestId(`customization-${OWN}`);
    expect(within(own).getByRole('heading', { name: 'Loaner tools' })).toBeDefined();
    expect(within(own).getByTestId('feature-origin').textContent).toBe('Made by your team.');
    expect(within(own).getByText('Not published yet.')).toBeDefined();
    expect(within(own).getByText('Draft')).toBeDefined();
    expect(within(own).getByRole('button', { name: 'Change Loaner tools' })).toBeDefined();

    const template = screen.getByTestId('customization-equipment-management');
    expect(within(template).getByTestId('feature-origin').textContent).toBe(
      'From a FieldOps template.',
    );
    expect(within(template).getByText(/^Version 1\.0\.0, from FieldOps/)).toBeDefined();

    // The new feature is in the picker by its name, next to "Something new".
    const options = within(screen.getByRole('combobox', { name: 'In' }))
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(options).toEqual(['Equipment management', 'Loaner tools', 'Something new']);

    const tile = screen.getByTestId('template-customer-issue-tracking');
    expect(
      within(tile).getByText('Log customer issues against a job and follow them to a fix.'),
    ).toBeDefined();
    expect(
      within(within(tile).getByRole('list', { name: 'What Customer issue tracking adds' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      '2 pages: Customer issues and Issue',
      'Shows on: Job detail panel',
      'Keeps its own records: issues',
    ]);
    expect(
      within(tile).getByRole('button', { name: 'Use the Customer issue tracking template' }),
    ).toBeDefined();
  });

  it('says plainly that a template waits for review before anyone gets it', async () => {
    const waiting: FeatureState = {
      ...TEMPLATE,
      requests: [
        {
          id: 'pub_1',
          kind: 'publish',
          state: 'awaiting_approval',
          version: '1.0.0',
          artifactDigest: 'sha256:cccc',
          requestedAt: '2026-12-05T09:00:00Z',
          reason: null,
          nextStep: null,
        },
      ],
    };
    stubRelay(connectedRoutes({ 'GET features': { body: { features: [EQUIPMENT, waiting] } } }));
    render(<EachformStudio provider="FieldOps" />);
    const row = await screen.findByTestId('customization-customer-issue-tracking');
    expect(within(row).getByText('Waiting for review')).toBeDefined();
    expect(within(row).getByText('Requested Dec 5, 2026.')).toBeDefined();
  });
});

describe('renaming the organization’s own feature', () => {
  it('renames it from the Editor; only the name changes', async () => {
    let name = 'Loaner tools';
    localStorage.setItem(
      'eachform.studio.conversations',
      JSON.stringify({ [`${BOOTSTRAP.instance}:${OWN}`]: CONVERSATION }),
    );
    const calls = stubRelay(
      connectedRoutes({
        'GET capabilities': { body: WITH_BLANK },
        'GET features': () => ({ body: { features: [EQUIPMENT, { ...LOANERS, name }] } }),
        [`GET authoring/conversations/${CONVERSATION}`]: { body: blankView(true) },
        [`POST features/${OWN}/name`]: (call) => {
          const body: unknown = call.body;
          name = typeof body === 'object' && body !== null ? String(Reflect.get(body, 'name')) : '';
          return { body: { feature: OWN, name } };
        },
      }),
    );
    render(<EachformStudio provider="FieldOps" />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Continue changing Loaner tools' }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Rename Loaner tools' }));
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' });
    await userEvent.clear(input);
    await userEvent.type(input, 'Tool loans');
    await userEvent.click(screen.getByRole('button', { name: 'Save name' }));
    expect(await screen.findByRole('heading', { name: 'Tool loans' })).toBeDefined();
    expect(calls.find((call) => call.path === `features/${OWN}/name`)?.body).toEqual({
      name: 'Tool loans',
    });
  });

  it('offers no rename for a provider feature', async () => {
    localStorage.setItem(
      'eachform.studio.conversations',
      JSON.stringify({
        [`${BOOTSTRAP.instance}:equipment-management`]: '0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b',
      }),
    );
    stubRelay(
      connectedRoutes({
        'GET authoring/conversations/0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b': {
          body: conversationView(),
        },
      }),
    );
    render(<EachformStudio provider="FieldOps" />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Continue changing Equipment management' }),
    );
    await screen.findByText('Draft 1 adds a page.');
    expect(screen.queryByRole('button', { name: /^Rename/ })).toBeNull();
  });
});

describe('a conversation on Home', () => {
  const EARLIER = '0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b';
  const remember = (base: string | null) =>
    localStorage.setItem(
      'eachform.studio.conversations',
      JSON.stringify({ [`${BOOTSTRAP.instance}:equipment-management`]: { id: EARLIER, base } }),
    );

  it('is a draft in progress while it starts from the version the organization runs', async () => {
    remember('sha256:aaaa');
    stubRelay(connectedRoutes({}));
    render(<EachformStudio provider="FieldOps" />);
    const row = await screen.findByTestId('customization-equipment-management');
    await within(row).findByRole('button', { name: 'Continue changing Equipment management' });
    expect(within(row).getByText('You have a draft in progress.')).toBeDefined();
  });

  it('is closed once a later version is live: Change opens a new conversation', async () => {
    // Published from it (or restored past it): the organization runs another artifact now.
    remember('sha256:0ld0');
    const calls = stubRelay(
      connectedRoutes({ 'POST authoring/conversations': { body: conversationView() } }),
    );
    render(<EachformStudio provider="FieldOps" />);
    const row = await screen.findByTestId('customization-equipment-management');
    const change = await within(row).findByRole('button', {
      name: 'Change Equipment management',
    });
    expect(within(row).queryByText('You have a draft in progress.')).toBeNull();
    await userEvent.click(change);
    await screen.findByText('Draft 1 adds a page.');
    expect(calls.some((call) => call.path === `authoring/conversations/${EARLIER}`)).toBe(false);
    expect(
      calls.find((call) => call.method === 'POST' && call.path === 'authoring/conversations')?.body,
    ).toEqual({ feature: 'equipment-management' });
  });

  it('of a new feature is closed once the feature is published', async () => {
    remember(null);
    stubRelay(connectedRoutes({}));
    render(<EachformStudio provider="FieldOps" />);
    const row = await screen.findByTestId('customization-equipment-management');
    await within(row).findByRole('button', { name: 'Change Equipment management' });
    expect(within(row).queryByText('You have a draft in progress.')).toBeNull();
  });
});

describe('a status’s reasons', () => {
  it('shows a short reason, and folds a long one away under Why', () => {
    const { container, rerender } = render(<StatusDetail detail="Uses jobs.recordInspection." />);
    expect(screen.getByText('Uses jobs.recordInspection.')).toBeDefined();
    expect(container.querySelector('details')).toBeNull();
    rerender(<StatusDetail detail={'Adds a page: needs your provider’s review. '.repeat(8)} />);
    expect(container.querySelector('details')?.open).toBe(false);
    expect(screen.getByText('Why')).toBeDefined();
  });
});

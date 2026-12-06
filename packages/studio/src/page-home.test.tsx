// @vitest-environment jsdom

import { act, cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EachformStudioDrawer } from './drawer.tsx';
import { drawerStore } from './store.ts';
import type { StudioEntry } from './store.ts';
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

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  act(() => drawerStore.close());
  vi.unstubAllGlobals();
});

const SLOT = 'job.details.sidebar';
const OWN = 'studio-tenant-01980000000070008000000000000abc';
const CONVERSATION = '0198aaaa-0000-7000-8000-00000000c0de';
const JOB_PAGE: StudioEntry = {
  surface: SLOT,
  context: { jobId: 'job-1' },
  page: 'job page',
  region: 'job.details.main',
};
const PLACING = { ...BOOTSTRAP, authoring: { features: null, blank: true, places: [SLOT] } };

/** Equipment shows a panel on the job page; Issues is not installed. */
const ON_THE_JOB: FeatureState = {
  ...EQUIPMENT,
  active: EQUIPMENT.active ? { ...EQUIPMENT.active, slots: [SLOT] } : null,
};

/** A new feature's conversation (no base), before and after its first draft. */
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
  view.turns[1].text = 'Drafted Equipment on this job: a panel on the job page.';
  view.draft.preview.feature = OWN;
  return view;
}

async function openOn(entry: StudioEntry): Promise<HTMLElement> {
  render(<EachformStudioDrawer provider="FieldOps" />);
  act(() => drawerStore.open(entry));
  return screen.findByRole('dialog', { name: 'Customize FieldOps' });
}

describe('Home opened from a page', () => {
  it('is about that page: what is on it first, each with Change', async () => {
    stubRelay(
      connectedRoutes({
        'GET capabilities': { body: PLACING },
        'GET features': { body: { features: [ON_THE_JOB, ISSUES] } },
      }),
    );
    await openOn(JOB_PAGE);
    expect(await screen.findByRole('heading', { name: 'This job page' })).toBeDefined();
    const here = screen.getByTestId('studio-on-this-page');
    expect(within(here).getByRole('heading', { name: 'On this job page' })).toBeDefined();
    const row = within(here).getByTestId('customization-equipment-management');
    expect(within(row).getByTestId('feature-where').textContent).toBe('Shows on this job page. ');
    expect(within(row).getByRole('button', { name: 'Change Equipment management' })).toBeDefined();
    // Not installed, so not on this page.
    expect(within(here).queryByTestId('customization-customer-issue-tracking')).toBeNull();
    // The page has a region: Rearrange opens the region editor (E6-p).
    const rearrange = screen.getByTestId('studio-rearrange');
    expect(
      within(rearrange).getByRole('heading', { name: 'Rearrange this job page' }),
    ).toBeDefined();
    expect(within(rearrange).getByRole('button', { name: 'Rearrange' })).toBeDefined();
    expect(screen.getByTestId('studio-elsewhere')).toBeDefined();
  });

  it('on a feature page, lists the feature the page is part of, and offers no add here', async () => {
    stubRelay(
      connectedRoutes({
        'GET capabilities': { body: PLACING },
        'GET features': { body: { features: [EQUIPMENT, ISSUES] } },
      }),
    );
    await openOn({ surface: 'custom.page', feature: 'equipment-management' });
    expect(await screen.findByRole('heading', { name: 'This page' })).toBeDefined();
    const row = within(screen.getByTestId('studio-on-this-page')).getByTestId(
      'customization-equipment-management',
    );
    expect(within(row).getByTestId('feature-where').textContent).toBe('This page is part of it. ');
    // Feature pages are not a slot a draft can be placed in.
    expect(screen.queryByTestId('studio-prompt')).toBeNull();
  });

  it('says plainly when nothing is customized on the page yet', async () => {
    stubRelay(connectedRoutes({ 'GET capabilities': { body: PLACING } }));
    await openOn(JOB_PAGE);
    expect(await screen.findByText('Nothing is customized on this job page yet.')).toBeDefined();
  });

  it('adds something new to this page: the draft is placed in the page’s slot', async () => {
    const calls = stubRelay(
      connectedRoutes({
        'GET capabilities': { body: PLACING },
        'POST authoring/conversations': { body: blankView(false) },
        [`POST authoring/conversations/${CONVERSATION}/turns`]: { body: blankView(true) },
      }),
    );
    await openOn(JOB_PAGE);
    const prompt = await screen.findByLabelText('Add something to this job page');
    // A new feature of the organization's own is what "Add something here" starts by default.
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'In' }).value).toBe(
      ':something-new',
    );
    await userEvent.type(prompt, 'The equipment we brought to this job');
    await userEvent.type(screen.getByLabelText('Called'), 'Equipment on site');
    await userEvent.click(screen.getByRole('button', { name: 'Start' }));

    expect(
      await screen.findByText('Drafted Equipment on this job: a panel on the job page.'),
    ).toBeDefined();
    const start = calls.find(
      (call) => call.method === 'POST' && call.path === 'authoring/conversations',
    );
    expect(start?.body).toEqual({ start: 'blank', name: 'Equipment on site' });
    const turn = calls.find((call) => call.path.endsWith('/turns'));
    expect(turn?.body).toEqual({
      message: 'The equipment we brought to this job',
      expectedVersion: 0,
      turnId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      place: { slot: SLOT },
    });
    // Remembered, so Home on this page lists the draft before it is published.
    expect(JSON.parse(localStorage.getItem('eachform.studio.places') ?? '{}')).toEqual({
      [`${BOOTSTRAP.instance}:${OWN}`]: SLOT,
    });
  });

  it('lists a new feature drafted here before it is published', async () => {
    localStorage.setItem(
      'eachform.studio.places',
      JSON.stringify({ [`${BOOTSTRAP.instance}:${OWN}`]: SLOT }),
    );
    const drafted: FeatureState = {
      feature: OWN,
      name: 'Equipment on site',
      owner: 'tenant',
      origin: 'tenant',
      active: null,
      offers: [],
      requests: [],
      history: [],
    };
    stubRelay(
      connectedRoutes({
        'GET capabilities': { body: PLACING },
        'GET features': { body: { features: [EQUIPMENT, drafted] } },
      }),
    );
    await openOn(JOB_PAGE);
    const row = await screen.findByTestId(`customization-${OWN}`);
    expect(within(row).getByTestId('feature-where').textContent).toBe(
      'Drafted for this job page. ',
    );
    expect(within(row).getByText('Not published yet.')).toBeDefined();
  });

  it('does not offer to add here where the relay cannot place a draft', async () => {
    stubRelay(
      connectedRoutes({
        'GET capabilities': {
          body: { ...BOOTSTRAP, authoring: { features: null, blank: true } },
        },
      }),
    );
    await openOn(JOB_PAGE);
    await screen.findByRole('heading', { name: 'This job page' });
    expect(screen.queryByTestId('studio-prompt')).toBeNull();
    // Something new still has its way in, elsewhere.
    await userEvent.click(screen.getByRole('button', { name: 'Build something new' }));
    expect(await screen.findByLabelText('What should your new feature do?')).toBeDefined();
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'In' }).value).toBe(
      ':something-new',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Back to this job page' }));
    expect(await screen.findByRole('heading', { name: 'This job page' })).toBeDefined();
  });

  it('shows every customization a step away, and comes back to the page', async () => {
    stubRelay(connectedRoutes({ 'GET capabilities': { body: PLACING } }));
    await openOn({ surface: SLOT });
    // Without the host's word for it, the page is "this page".
    await screen.findByRole('heading', { name: 'This page' });
    await userEvent.click(screen.getByRole('button', { name: 'See all customizations' }));
    expect(await screen.findByRole('heading', { name: 'Your customizations' })).toBeDefined();
    await userEvent.click(screen.getByRole('button', { name: 'Back to this page' }));
    expect(await screen.findByLabelText('Add something to this page')).toBeDefined();
  });

  it('keeps drafting for the page when Change opens a feature shown there', async () => {
    const calls = stubRelay(
      connectedRoutes({
        'GET capabilities': { body: PLACING },
        'GET features': { body: { features: [ON_THE_JOB] } },
        'POST authoring/conversations': { body: conversationView() },
        'POST authoring/conversations/0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b/turns': {
          body: conversationView(),
        },
      }),
    );
    await openOn(JOB_PAGE);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Change Equipment management' }),
    );
    await screen.findByText('Draft 1 adds a page.');
    // Opening the Editor moves focus to its heading; type only once it has.
    await vi.waitFor(() => expect(document.activeElement?.tagName).toBe('H2'));
    await userEvent.type(screen.getByLabelText('Describe a change'), 'Show the serial number');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await vi.waitFor(() =>
      expect(calls.find((call) => call.path.endsWith('/turns'))?.body).toMatchObject({
        message: 'Show the serial number',
        place: { slot: SLOT },
      }),
    );
  });
});

describe('Home opened anywhere else', () => {
  it('leads with a new feature and the organization’s customizations, as before', async () => {
    stubRelay(
      connectedRoutes({
        'GET capabilities': { body: PLACING },
        'GET features': { body: { features: [ON_THE_JOB, ISSUES] } },
      }),
    );
    render(<EachformStudio provider="FieldOps" />);
    expect(await screen.findByLabelText('What do you want to change?')).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Your customizations' })).toBeDefined();
    expect(screen.queryByTestId('studio-page-home')).toBeNull();
    expect(screen.queryByTestId('studio-back-to-page')).toBeNull();
  });
});

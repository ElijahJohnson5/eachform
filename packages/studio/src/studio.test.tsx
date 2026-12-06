// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EachformStudio } from './studio.tsx';
import {
  BOOTSTRAP,
  EQUIPMENT,
  connectedRoutes,
  conversationView,
  stubRelay,
} from './test-relay.ts';

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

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

function publication(state: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'pub_1',
    kind: 'publish',
    state,
    version: '1.1.0',
    artifactDigest: 'sha256:dddd',
    reason: null,
    nextStep: null,
    ...extra,
  };
}

async function openEditor(): Promise<void> {
  await userEvent.click(await screen.findByRole('button', { name: 'Change Equipment management' }));
  await screen.findByRole('heading', { name: 'Equipment management' });
}

describe('Studio in page mode', () => {
  it('connects, then shows the prompt, the customizations and the templates', async () => {
    const calls = stubRelay(connectedRoutes());
    render(<EachformStudio provider="FieldOps" />);
    expect(
      await screen.findByRole('heading', { name: 'Customize FieldOps', level: 1 }),
    ).toBeDefined();
    expect(await screen.findByLabelText('What do you want to change?')).toBeDefined();
    const row = screen.getByTestId('customization-equipment-management');
    expect(within(row).getByText('Live')).toBeDefined();
    expect(within(row).getByText(/Version 1\.0\.0, from FieldOps/)).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Start from a template' })).toBeDefined();
    expect(screen.getByTestId('template-customer-issue-tracking')).toBeDefined();
    // Every request carries the CSRF header; after connecting, the relay's instance binding.
    expect(calls.every((call) => call.headers['x-eachform-request'] === '1')).toBe(true);
    const features = calls.find((call) => call.path === 'features');
    expect(features?.headers['x-eachform-studio-instance']).toBe(BOOTSTRAP.instance);
    // No workspace card, no connection details, no technical details by default.
    expect(screen.queryByText(/tenant_acme|app_1|env_1/)).toBeNull();
    expect(screen.queryByText('Technical details')).toBeNull();
  });

  it('shows a connection problem as one state with one way forward', async () => {
    let healthy = false;
    stubRelay(
      connectedRoutes({
        'GET capabilities': () =>
          healthy ? { body: BOOTSTRAP } : { status: 503, body: { code: 'studio_unavailable' } },
      }),
    );
    render(<EachformStudio provider="FieldOps" />);
    const state = await screen.findByTestId('studio-connection');
    expect(
      within(state).getByRole('heading', { name: 'Studio can’t connect right now' }),
    ).toBeDefined();
    healthy = true;
    await userEvent.click(within(state).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText('What do you want to change?')).toBeDefined();
  });

  it('says when Studio is not on for the organization', async () => {
    stubRelay({ 'GET capabilities': { status: 403, body: { code: 'studio_not_enabled' } } });
    render(<EachformStudio provider="FieldOps" />);
    expect(
      await screen.findByText('Ask FieldOps to turn Studio on for your organization.'),
    ).toBeDefined();
  });

  it('replaces everything with a reload when the organization changes in another tab', async () => {
    let changed = false;
    stubRelay(
      connectedRoutes({
        'GET features': () =>
          changed
            ? {
                status: 409,
                body: {
                  code: 'studio_context_changed',
                  message: 'Your organization changed in another tab. Reload Studio to continue.',
                },
              }
            : { body: { features: [EQUIPMENT] } },
      }),
    );
    render(<EachformStudio provider="FieldOps" />);
    await screen.findByTestId('customization-equipment-management');
    changed = true;
    window.dispatchEvent(new Event('focus'));
    expect(await screen.findByRole('button', { name: 'Reload Studio' })).toBeDefined();
    expect(screen.queryByTestId('customization-equipment-management')).toBeNull();
  });

  it('starts a conversation from the prompt and sends it as the first turn', async () => {
    const calls = stubRelay(
      connectedRoutes({
        'POST authoring/conversations': { body: conversationView() },
        'POST authoring/conversations/0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b/turns': {
          body: conversationView(),
        },
      }),
    );
    render(<EachformStudio provider="FieldOps" />);
    await userEvent.type(
      await screen.findByLabelText('What do you want to change?'),
      'List equipment out of service',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(await screen.findByRole('heading', { name: 'Equipment management' })).toBeDefined();
    await screen.findByText('Draft 1 adds a page.');
    const turn = calls.find((call) => call.path.endsWith('/turns'));
    expect(turn?.body).toEqual({
      message: 'List equipment out of service',
      expectedVersion: 3,
      turnId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(screen.getByTestId('studio-status').textContent).toBe('Draft');
    expect(screen.getByText('Draft: your team doesn’t see it until you publish.')).toBeDefined();
  });
});

function editorRoutes(candidates: readonly unknown[], canPublish = true) {
  localStorage.setItem(
    'eachform.studio.conversations',
    JSON.stringify({
      [`${BOOTSTRAP.instance}:equipment-management`]: '0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b',
    }),
  );
  return connectedRoutes({
    'GET capabilities': { body: { ...BOOTSTRAP, canPublish } },
    'GET authoring/conversations/0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b': {
      body: conversationView({ candidates }),
    },
  });
}

async function openDraft(): Promise<void> {
  await userEvent.click(
    await screen.findByRole('button', { name: 'Continue changing Equipment management' }),
  );
  await screen.findByText('Draft 1 adds a page.');
}

describe('publishing from the Editor', () => {
  it('offers Publish to a publisher and asks a non-publisher to find an admin', async () => {
    stubRelay(editorRoutes([]));
    render(<EachformStudio provider="FieldOps" />);
    await openDraft();
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDefined();
    cleanup();

    stubRelay(editorRoutes([READY_BUILD], false));
    render(<EachformStudio provider="FieldOps" />);
    await openDraft();
    expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
    expect(screen.getAllByText('Ask an admin to publish').length).toBeGreaterThan(0);
  });

  it.each([
    ['ready', READY_BUILD, 'Ready to publish', 'Checked and ready to publish.'],
    [
      'waiting for review',
      { ...READY_BUILD, publication: publication('awaiting_approval', { reason: 'Adds a page.' }) },
      'Waiting for review',
      'Waiting for FieldOps review. Your live version keeps running meanwhile.',
    ],
    [
      'publishing',
      { ...READY_BUILD, publication: publication('deploying') },
      'Publishing',
      'Publishing… your team keeps the current version until this one is switched on.',
    ],
    ['live', { ...READY_BUILD, publication: publication('active') }, 'Live', 'Live for your team.'],
    [
      'blocked',
      { ...READY_BUILD, publication: publication('blocked', { reason: 'A guard failed.' }) },
      'Blocked',
      'FieldOps hasn’t finished switching this change on. Your live version is unchanged.',
    ],
    [
      'denied',
      {
        ...READY_BUILD,
        publication: publication('refused', {
          decision: {
            outcome: 'deny',
            reasons: [{ message: 'Pages for technicians need review.' }],
            alternatives: ['Limit the page to administrators.'],
          },
        }),
      },
      'Denied',
      'FieldOps’s rules don’t allow publishing this change.',
    ],
  ])('shows the %s state in one pill and one sentence', async (_name, build, pill, sentence) => {
    stubRelay(editorRoutes([build]));
    render(<EachformStudio provider="FieldOps" />);
    await openDraft();
    expect(screen.getByTestId('studio-status').textContent).toBe(pill);
    expect(
      within(screen.getByTestId('draft-status')).getByText(sentence, { exact: false }),
    ).toBeDefined();
  });

  it('checks the draft, shows what it changes, then requests publication with the binding', async () => {
    let candidates: readonly unknown[] = [];
    const calls = stubRelay({
      ...editorRoutes([]),
      'GET authoring/conversations/0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b': () => ({
        body: conversationView({ candidates }),
      }),
      'POST authoring/conversations/0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b/candidates': () => {
        candidates = [READY_BUILD];
        return { body: conversationView({ candidates }) };
      },
      'GET offers/offer_7/preview': {
        body: {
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
        },
      },
      'POST offers/offer_7/publication': () => {
        candidates = [{ ...READY_BUILD, publication: publication('awaiting_approval') }];
        return { body: publication('awaiting_approval') };
      },
    });
    render(<EachformStudio provider="FieldOps" />);
    await openDraft();
    await userEvent.click(screen.getByRole('button', { name: 'Publish' }));
    const dialog = await screen.findByRole('dialog', { name: 'Publish to your team?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Publish' }));
    expect(
      await screen.findByText('Waiting for review', { selector: '[data-testid="studio-status"]' }),
    ).toBeDefined();
    const build = calls.find((call) => call.path.endsWith('/candidates'));
    expect(build?.body).toEqual({ draftVersion: 1 });
    const request = calls.find((call) => call.path === 'offers/offer_7/publication');
    expect(request?.body).toEqual({ bindingDigest: 'sha256:binding' });
  });

  it('says in the dialog why a draft cannot be checked, instead of waiting forever', async () => {
    stubRelay({
      ...editorRoutes([]),
      'POST authoring/conversations/0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b/candidates': {
        status: 409,
        body: { code: 'no_fixtures', message: 'FieldOps has no sample data for this feature.' },
      },
    });
    render(<EachformStudio provider="FieldOps" />);
    await openDraft();
    await userEvent.click(screen.getByRole('button', { name: 'Publish' }));
    const refused = await screen.findByTestId('draft-build-refused');
    expect(refused.textContent).toContain('FieldOps has no sample data for this feature.');
    const dialog = screen.getByRole('dialog', { name: 'Publish' });
    expect(within(dialog).queryByText('Checking your changes…')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Check again' })).toBeDefined();
  });

  it('notices at three turns left, and not before', async () => {
    stubRelay({
      ...editorRoutes([]),
      'GET authoring/conversations/0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b': {
        body: conversationView({ turnsLeft: 4 }),
      },
    });
    render(<EachformStudio provider="FieldOps" />);
    await openDraft();
    expect(screen.queryByTestId('turns-notice')).toBeNull();
    cleanup();
    stubRelay({
      ...editorRoutes([]),
      'GET authoring/conversations/0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b': {
        body: conversationView({ turnsLeft: 3 }),
      },
    });
    render(<EachformStudio provider="FieldOps" />);
    await openDraft();
    expect(screen.getByTestId('turns-notice').textContent).toContain('3 more changes');
  });
});

describe('technical details', () => {
  it('appear only when the host asks for them', async () => {
    stubRelay(connectedRoutes());
    render(<EachformStudio provider="FieldOps" />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'History of Equipment management' }),
    );
    await screen.findByRole('heading', { name: 'History of Equipment management' });
    expect(screen.queryByText('Technical details')).toBeNull();
    expect(screen.queryByText('sha256:aaaa')).toBeNull();
    cleanup();

    stubRelay(connectedRoutes());
    render(<EachformStudio provider="FieldOps" showTechnicalDetails />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'History of Equipment management' }),
    );
    await screen.findByRole('heading', { name: 'History of Equipment management' });
    expect(screen.getAllByText('Technical details').length).toBeGreaterThan(0);
    expect(screen.getByText('sha256:aaaa')).toBeDefined();
  });
});

describe('History', () => {
  it('restores an earlier version, saying the data is kept', async () => {
    const calls = stubRelay(
      connectedRoutes({
        'POST features/equipment-management/rollback': {
          body: {
            ...publication('awaiting_approval'),
            kind: 'rollback',
            version: '0.9.0',
          },
        },
      }),
    );
    render(<EachformStudio provider="FieldOps" />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'History of Equipment management' }),
    );
    const versions = await screen.findAllByTestId('revision');
    expect(versions).toHaveLength(2);
    expect(within(versions[0] ?? document.body).getByText('Live now')).toBeDefined();
    await userEvent.click(screen.getByRole('button', { name: 'Restore 0.9.0' }));
    const dialog = screen.getByRole('dialog', { name: 'Restore version 0.9.0?' });
    expect(within(dialog).getByText(/Your data is kept/)).toBeDefined();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Restore 0.9.0' }));
    const rollback = calls.find((call) => call.path.endsWith('/rollback'));
    expect(rollback?.body).toEqual({
      targetArtifactDigest: 'sha256:bbbb',
      expectedArtifactDigest: 'sha256:aaaa',
    });
  });

  it('offers no Restore to someone who cannot publish', async () => {
    stubRelay(
      connectedRoutes({ 'GET capabilities': { body: { ...BOOTSTRAP, canPublish: false } } }),
    );
    render(<EachformStudio provider="FieldOps" />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'History of Equipment management' }),
    );
    await screen.findAllByTestId('revision');
    expect(screen.queryByRole('button', { name: /Restore/ })).toBeNull();
    expect(screen.getByText('Ask an admin to restore an earlier version.')).toBeDefined();
  });
});

// Keep `openEditor` exercised: a feature without a remembered conversation starts a new one.
describe('starting fresh', () => {
  it('opens the Editor on a new conversation for an installed feature', async () => {
    stubRelay(connectedRoutes({ 'POST authoring/conversations': { body: conversationView() } }));
    render(<EachformStudio provider="FieldOps" />);
    await openEditor();
    expect(await screen.findByText('Draft 1 adds a page.')).toBeDefined();
  });
});

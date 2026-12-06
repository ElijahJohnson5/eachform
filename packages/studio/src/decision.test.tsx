// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EachformStudio } from './studio.tsx';
import { BOOTSTRAP, connectedRoutes, conversationView, stubRelay } from './test-relay.ts';
import type { RelayRoutes } from './test-relay.ts';

// The publish policy's prediction (preview) and refusal (409 `policy_denied`) in the dialog.

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const CONVERSATION = '0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b';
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

function preview(decision: unknown): Record<string, unknown> {
  return {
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
    decision,
  };
}

function routes(decision: unknown, extra: RelayRoutes = {}): RelayRoutes {
  localStorage.setItem(
    'eachform.studio.conversations',
    JSON.stringify({ [`${BOOTSTRAP.instance}:equipment-management`]: CONVERSATION }),
  );
  return connectedRoutes({
    [`GET authoring/conversations/${CONVERSATION}`]: {
      body: conversationView({ candidates: [READY_BUILD] }),
    },
    'GET offers/offer_7/preview': { body: preview(decision) },
    ...extra,
  });
}

async function openPublish(
  title = 'Publish to your team?',
  technical = false,
): Promise<HTMLElement> {
  render(<EachformStudio provider="FieldOps" showTechnicalDetails={technical} />);
  await userEvent.click(
    await screen.findByRole('button', { name: 'Continue changing Equipment management' }),
  );
  await screen.findByText('Draft 1 adds a page.');
  await userEvent.click(screen.getByRole('button', { name: 'Publish' }));
  return screen.findByRole('dialog', { name: title });
}

describe('the publish policy in the publish dialog', () => {
  it('says a review comes first, and why', async () => {
    stubRelay(
      routes({
        outcome: 'review',
        reasons: [{ code: 'rule', outcome: 'review', message: 'New pages are reviewed.' }],
        alternatives: [],
        rules: ['pages'],
        policy: 'sha256:p',
      }),
    );
    const dialog = await openPublish();
    const outlook = within(dialog).getByTestId('policy-outlook');
    expect(
      within(outlook).getByText('FieldOps reviews this change before it goes live.'),
    ).toBeDefined();
    expect(within(outlook).getByText('New pages are reviewed.')).toBeDefined();
    expect(within(dialog).getByRole('button', { name: 'Publish' })).toBeDefined();
  });

  it('names the host, not rule ids, and offers the way to publish without review', async () => {
    const decision = {
      outcome: 'review',
      reasons: [
        {
          code: 'rule',
          outcome: 'review',
          rule: 'audience-outside-surface',
          message:
            'Shows the page “Crew workspace” to technician: this needs a review before it goes live.',
          alternative:
            'Keep the page to supervisor and admin, which this kind of page is meant for, to publish without review.',
        },
      ],
      alternatives: [
        'Keep the page to supervisor and admin, which this kind of page is meant for, to publish without review.',
      ],
      rules: ['audience-outside-surface'],
    };
    stubRelay(routes(decision));
    const dialog = await openPublish();
    const outlook = within(dialog).getByTestId('policy-outlook');
    expect(outlook.textContent).toContain('FieldOps reviews this change before it goes live.');
    expect(outlook.textContent).toContain('Keep the page to supervisor and admin');
    expect(outlook.textContent).not.toMatch(/audience-outside-surface|provider/);
    cleanup();

    // Provider staff see the rule under Technical details.
    stubRelay(routes(decision));
    const staff = await openPublish('Publish to your team?', true);
    expect(within(staff).getByTestId('technical-details').textContent).toContain(
      'audience-outside-surface',
    );
  });

  it('says a permitted change goes live right away', async () => {
    stubRelay(routes({ outcome: 'permit', reasons: [], alternatives: [], rules: [] }));
    const dialog = await openPublish();
    expect(within(dialog).getByTestId('policy-outlook').textContent).toBe(
      'FieldOps’s rules let this change go live right away.',
    );
  });

  it('hides Publish when the policy would deny the change, with what to do instead', async () => {
    stubRelay(
      routes({
        outcome: 'deny',
        reasons: [{ message: 'Technicians may not delete records.' }],
        alternatives: ['Keep deleting to administrators.'],
      }),
    );
    const dialog = await openPublish('This change can’t be published');
    const denied = within(dialog).getByTestId('policy-denied');
    expect(within(denied).getByText('Technicians may not delete records.')).toBeDefined();
    expect(within(denied).getByText('Keep deleting to administrators.')).toBeDefined();
    expect(within(dialog).queryByRole('button', { name: 'Publish' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Change the draft' })).toBeDefined();
  });

  it('shows a refusal from publishing (409 policy_denied) with its reasons and alternatives', async () => {
    stubRelay(
      routes(null, {
        'POST offers/offer_7/publication': {
          status: 409,
          body: {
            code: 'policy_denied',
            message: 'This change cannot be published.',
            details: {
              decision: 'dec_1',
              outcome: 'deny',
              reasons: [{ code: 'floor.breaking', outcome: 'deny', message: 'Drops a field.' }],
              alternatives: ['Keep the field and hide it instead.'],
              rules: [],
            },
          },
        },
      }),
    );
    const dialog = await openPublish();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Publish' }));
    const refused = await screen.findByRole('dialog', { name: 'This change can’t be published' });
    const denied = within(refused).getByTestId('policy-denied');
    expect(within(denied).getByText('Drops a field.')).toBeDefined();
    expect(within(denied).getByText('Keep the field and hide it instead.')).toBeDefined();
    expect(within(refused).queryByRole('button', { name: 'Publish' })).toBeNull();
  });
});

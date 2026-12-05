// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EachformStudio } from './studio.tsx';
import { BOOTSTRAP, connectedRoutes, conversationView, stubRelay } from './test-relay.ts';

// The editor follows a conversation in the background, so the screen catches up with changes
// made elsewhere (a provider's reinstall, a build finishing) without a reload.

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const CONVERSATION = '0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b';

function withCurrent(current: boolean): unknown {
  const view = conversationView();
  if (typeof view !== 'object' || view === null) throw new Error('fixture');
  const conversation: unknown = Reflect.get(view, 'conversation');
  return { ...view, conversation: { ...Object(conversation), current } };
}

describe('following a conversation', () => {
  it('opens a closed conversation again once its base version runs again', async () => {
    localStorage.setItem(
      'eachform.studio.conversations',
      JSON.stringify({ [`${BOOTSTRAP.instance}:equipment-management`]: CONVERSATION }),
    );
    let reads = 0;
    stubRelay(
      connectedRoutes({
        [`GET authoring/conversations/${CONVERSATION}`]: () => {
          reads += 1;
          return { body: withCurrent(reads > 1) };
        },
      }),
    );
    render(<EachformStudio provider="FieldOps" />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Continue changing Equipment management' }),
    );
    const composer = await screen.findByLabelText('Describe a change');
    expect(composer).toHaveProperty('disabled', true);
    await waitFor(() => expect(composer).toHaveProperty('disabled', false), { timeout: 4000 });
  });
});

// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EachformStudio } from './studio.tsx';
import { BOOTSTRAP, EQUIPMENT, connectedRoutes, stubRelay } from './test-relay.ts';
import type { FeatureState } from './types.ts';

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const OWN = 'studio-tenant-01980000000070008000000000000abc';
const DIGEST = `sha256:${'d'.repeat(64)}`;
const WITH_BLANK = { ...BOOTSTRAP, authoring: { features: null, blank: true } };

const LAYOUT: FeatureState = {
  feature: OWN,
  name: 'Job page layout',
  owner: 'tenant',
  origin: 'tenant',
  active: {
    version: '1.0.0',
    artifactDigest: DIGEST,
    state: 'enabled',
    turnedOff: null,
    settled: true,
    places: [{ kind: 'region', label: 'The job page' }],
  },
  offers: [],
  requests: [],
  history: [{ version: '1.0.0', artifactDigest: DIGEST, current: true }],
};

const OFF: FeatureState = {
  ...LAYOUT,
  active: LAYOUT.active && {
    ...LAYOUT.active,
    state: 'disabled',
    turnedOff: { by: 'tenant', at: '2026-12-06T09:30:00Z', you: true },
  },
  switches: [{ state: 'disabled', by: 'tenant', at: '2026-12-06T09:30:00Z' }],
};

describe('turning an own feature off and on (ADR-0043)', () => {
  it('says what changes, sends only the revision shown, and shows it off afterwards', async () => {
    let turnedOff = false;
    const calls = stubRelay(
      connectedRoutes({
        'GET capabilities': { body: WITH_BLANK },
        'GET features': () => ({ body: { features: [EQUIPMENT, turnedOff ? OFF : LAYOUT] } }),
        [`POST features/${OWN}/turn-off`]: () => {
          turnedOff = true;
          return { body: { feature: OWN, state: 'disabled', turnedOffBy: 'tenant' } };
        },
      }),
    );
    render(<EachformStudio provider="FieldOps" />);
    const row = await screen.findByTestId(`customization-${OWN}`);
    // A provider feature has no switch.
    expect(
      within(screen.getByTestId('customization-equipment-management')).queryByTestId('turn-off'),
    ).toBeNull();
    await userEvent.click(
      within(row).getByRole('button', { name: 'Turn off Job page layout for your team' }),
    );
    const dialog = screen.getByRole('dialog', { name: 'Turn off Job page layout for your team?' });
    expect(dialog.textContent).toContain('Your team stops seeing Job page layout on the job page.');
    expect(dialog.textContent).toContain('The job page goes back to FieldOps’s layout.');
    expect(dialog.textContent).toContain(
      'Its records are kept; turning it on again brings everything back.',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn off for your team' }));

    const turned = calls.find((call) => call.path === `features/${OWN}/turn-off`);
    expect(turned?.method).toBe('POST');
    expect(turned?.body).toEqual({ expectedArtifactDigest: DIGEST });
    const after = await screen.findByTestId(`customization-${OWN}`);
    await within(after).findByRole('button', { name: 'Turn Job page layout on again' });
    expect(within(after).getByTestId('studio-status').textContent).toContain('Off');
    expect(after.className).toContain('ef-row--off');
    // It is changed again once it's on.
    expect(within(after).queryByRole('button', { name: /^Change/ })).toBeNull();
  });

  it('shows the refusal naming what took its place, and keeps it off', async () => {
    const message =
      '“Our layout” already rearranges the job page for your organization, since you published it. Turn Our layout off first, or change the layout there.';
    stubRelay(
      connectedRoutes({
        'GET capabilities': { body: WITH_BLANK },
        'GET features': { body: { features: [OFF] } },
        [`POST features/${OWN}/turn-on`]: {
          status: 409,
          body: { code: 'region_occupied', message },
        },
      }),
    );
    render(<EachformStudio provider="FieldOps" />);
    const row = await screen.findByTestId(`customization-${OWN}`);
    await userEvent.click(
      within(row).getByRole('button', { name: 'Turn Job page layout on again' }),
    );
    const dialog = screen.getByRole('dialog', { name: 'Turn Job page layout on again?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn on again' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(message);
    // Trying again would only be refused again: the dialog offers the way out alone.
    expect(within(dialog).queryByRole('button', { name: 'Turn on again' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Keep it off' })).toBeTruthy();
  });

  it('lists the switch in History, with no Restore while it is off', async () => {
    stubRelay(
      connectedRoutes({
        'GET capabilities': { body: WITH_BLANK },
        'GET features': { body: { features: [OFF] } },
      }),
    );
    render(<EachformStudio provider="FieldOps" />);
    const row = await screen.findByTestId(`customization-${OWN}`);
    await userEvent.click(within(row).getByRole('button', { name: 'History of Job page layout' }));
    const history = await screen.findByTestId('studio-history');
    expect(within(history).getByTestId('studio-off').textContent).toContain(
      'You turned this off for your team on Dec 6, 2026. Its records are kept.',
    );
    const change = within(history).getAllByTestId('switch')[0];
    expect(change?.textContent).toContain('Turned off');
    expect(change?.textContent).toContain('By your organization in Studio, on Dec 6, 2026.');
    expect(within(history).getByText('Off now')).toBeTruthy();
    expect(
      within(history).getByRole('button', { name: 'Turn Job page layout on again' }),
    ).toBeTruthy();
  });
});

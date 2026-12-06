// @vitest-environment jsdom

import { draftOverride, menuBases } from '@eachform/react';
import type { MenuBasis } from '@eachform/react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EachformStudioDrawer, StudioLauncher } from './drawer.tsx';
import { drawerStore } from './store.ts';
import {
  BOOTSTRAP,
  EQUIPMENT,
  ISSUES,
  connectedRoutes,
  conversationView,
  stubRelay,
} from './test-relay.ts';
import type { RelayCall } from './test-relay.ts';

// "Customize the menu" (ADR-0041): from the menu itself or from Home, Studio opens its menu
// editor on the customization that arranges the menu. The admin reorders by keyboard, renames,
// groups and hides; entries the app keeps are locked with why; the menu behind previews it in
// place; Save menu sends one arrangeMenu batch.

const CONVERSATION = '0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b';
const BASE = `authoring/conversations/${CONVERSATION}`;
const MENU = 'app.navigation';

const OUTLINE = {
  name: MENU,
  label: 'The main menu',
  entries: [
    { id: 'jobs', label: 'Jobs', reserved: true },
    { id: 'customers', label: 'Customers', reserved: false },
    { id: 'team', label: 'Team', reserved: false },
    { id: 'customize', label: 'Customize', reserved: true },
  ],
  pages: true,
  profile: null,
};

const BASIS: MenuBasis = {
  menu: MENU,
  definition: { entries: OUTLINE.entries.map(({ id, reserved }) => ({ id, reserved })) },
  entries: [],
  pages: [{ key: 'page:equipment', label: 'Equipment', href: '/custom/equipment' }],
  profile: null,
};

function withMenus(): unknown {
  const view = conversationView();
  if (typeof view !== 'object' || view === null) throw new Error('fixture');
  return { ...view, menus: [OUTLINE] };
}

/** The host page: its menu (which tells Studio what it shows), a launcher on it, the drawer. */
function Host({ basis = true }: { readonly basis?: boolean }) {
  useEffect(() => (basis ? menuBases.publish(BASIS) : undefined), [basis]);
  return (
    <>
      <StudioLauncher menu={MENU}>Arrange this menu</StudioLauncher>
      <StudioLauncher />
      <EachformStudioDrawer provider="FieldOps" />
    </>
  );
}

let calls: RelayCall[] = [];
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(
    'eachform.studio.conversations',
    JSON.stringify({
      [`${BOOTSTRAP.instance}:equipment-management`]: { id: CONVERSATION, base: 'sha256:aaaa' },
    }),
  );
  const holder = {
    ...EQUIPMENT,
    active: EQUIPMENT.active && { ...EQUIPMENT.active, slots: [MENU] },
  };
  calls = stubRelay(
    connectedRoutes({
      'GET features': { body: { features: [holder, ISSUES] } },
      [`GET ${BASE}`]: { body: withMenus() },
      [`POST ${BASE}/ops`]: { status: 201, body: withMenus() },
    }),
  );
});
afterEach(() => {
  cleanup();
  act(() => drawerStore.close());
  vi.unstubAllGlobals();
});

const order = () =>
  screen.getAllByTestId(/^menu-(link|locked)$/).map((row) => row.getAttribute('data-link'));
const announced = () => screen.getByTestId('menu-announce').textContent;

describe('arranging the menu', () => {
  it('opens from the menu on the customization that arranges it, reserved entries locked', async () => {
    render(<Host />);
    await userEvent.click(screen.getByRole('button', { name: 'Arrange this menu' }));
    const editor = await screen.findByTestId('menu-editor');
    expect(within(editor).getByRole('heading', { name: 'Arrange the main menu' })).toBeDefined();
    expect(order()).toEqual([
      'entry:jobs',
      'entry:customers',
      'entry:team',
      'page:equipment',
      'entry:customize',
    ]);
    const [jobs] = screen.getAllByTestId('menu-locked');
    expect(jobs?.textContent).toContain('FieldOps keeps this one in place');
    // Locked rows offer nothing to press.
    expect(within(jobs ?? editor).queryAllByRole('button')).toEqual([]);
    expect(localStorage.getItem('eachform.studio.menus')).toContain('equipment-management');
  });

  it('reorders by keyboard with announcements, renames, groups and hides, then saves one batch', async () => {
    render(<Host />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Arrange this menu' }));
    await screen.findByTestId('menu-editor');

    const handle = screen.getByRole('button', { name: /^Move Equipment, 3 of 3/ });
    expect(handle.getAttribute('aria-describedby')).toBeTruthy();
    handle.focus();
    await user.keyboard(' ');
    expect(announced()).toContain('Equipment picked up, 3 of 3 in the menu');
    expect(handle.getAttribute('aria-pressed')).toBe('true');
    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^Move Equipment, 1 of 3/);
    await user.keyboard(' ');
    expect(announced()).toBe('Equipment dropped: 1 of 3 in the menu.');
    expect(order()).toEqual([
      'entry:jobs',
      'page:equipment',
      'entry:customers',
      'entry:team',
      'entry:customize',
    ]);

    await user.click(screen.getByRole('button', { name: 'Rename Customers' }));
    await user.clear(screen.getByRole('textbox', { name: 'New name for Customers' }));
    await user.keyboard('Clients{Enter}');
    expect(within(screen.getByTestId('menu-editor')).getByText('Was Customers')).toBeDefined();

    const team = screen
      .getAllByTestId('menu-link')
      .find((row) => row.dataset['link'] === 'entry:team');
    await user.click(within(team ?? document.body).getByRole('button', { name: 'Group' }));
    expect(announced()).toBe('Team is in a new group, “Tools”. Rename the group with its name.');
    expect(
      within(screen.getByTestId('menu-group')).getByRole('list', { name: 'In “Tools”' }),
    ).toBeDefined();

    await user.click(screen.getByRole('button', { name: 'Hide Clients from the menu' }));
    expect(within(screen.getByTestId('menu-hidden')).getByText('Customers')).toBeDefined();
    expect(screen.getByTestId('menu-state').textContent).toBe('Not saved yet');

    // The menu behind Studio shows it in place, unsaved.
    expect(draftOverride.get()?.label).toBe('Not saved yet');
    expect(draftOverride.get()?.menus?.[MENU]?.profile).toEqual({
      items: [{ page: 'equipment' }, { group: 'Tools', items: [{ entry: 'team' }] }],
      hidden: [{ entry: 'customers' }],
    });

    await user.click(screen.getByTestId('menu-save'));
    await waitFor(() =>
      expect(calls.filter((call) => call.path === `${BASE}/ops`)).toHaveLength(1),
    );
    expect(calls.find((call) => call.path === `${BASE}/ops`)?.body).toMatchObject({
      ops: {
        opsVersion: 1,
        ops: [
          {
            op: 'arrangeMenu',
            menu: MENU,
            profile: {
              items: [{ page: 'equipment' }, { group: 'Tools', items: [{ entry: 'team' }] }],
              hidden: [{ entry: 'customers' }],
            },
          },
        ],
      },
    });
  });

  it('puts a link back with Escape', async () => {
    render(<Host />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Arrange this menu' }));
    await screen.findByTestId('menu-editor');
    screen.getByRole('button', { name: /^Move Team/ }).focus();
    await user.keyboard(' {ArrowDown}');
    expect(order().slice(1, 4)).toEqual(['entry:customers', 'page:equipment', 'entry:team']);
    await user.keyboard('{Escape}');
    expect(order().slice(1, 4)).toEqual(['entry:customers', 'entry:team', 'page:equipment']);
    expect(announced()).toBe('Team put back.');
  });

  it('says why Studio did not save the menu, beside the menu', async () => {
    calls = stubRelay(
      connectedRoutes({
        'GET features': {
          body: {
            features: [
              { ...EQUIPMENT, active: EQUIPMENT.active && { ...EQUIPMENT.active, slots: [MENU] } },
              ISSUES,
            ],
          },
        },
        [`GET ${BASE}`]: { body: withMenus() },
        [`POST ${BASE}/ops`]: {
          status: 409,
          body: { code: 'edit_refused', message: 'Studio couldn’t make that change.' },
        },
      }),
    );
    render(<Host />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Arrange this menu' }));
    await screen.findByTestId('menu-editor');
    await user.click(screen.getByRole('button', { name: 'Hide Team from the menu' }));
    await user.click(screen.getByTestId('menu-save'));
    const refused = await screen.findByTestId('menu-refused');
    expect(refused.getAttribute('role')).toBe('alert');
    expect(refused.textContent).toBe('Studio couldn’t make that change.');
    expect(screen.getByTestId('menu-state').textContent).toBe('Not saved yet');
  });

  it('is offered on Home while the page shows a menu Studio can arrange', async () => {
    const { unmount } = render(<Host />);
    await userEvent.click(screen.getByRole('button', { name: 'Customize' }));
    const card = await screen.findByTestId('studio-menu-card');
    expect(within(card).getByRole('heading', { name: 'FieldOps’s menu' })).toBeDefined();
    await userEvent.click(within(card).getByRole('button', { name: 'Customize the menu' }));
    await screen.findByTestId('menu-editor');
    unmount();
    act(() => drawerStore.close());
    render(<Host basis={false} />);
    await userEvent.click(screen.getByRole('button', { name: 'Customize' }));
    await screen.findByTestId('studio-home');
    expect(screen.queryByTestId('studio-menu-card')).toBeNull();
  });
});

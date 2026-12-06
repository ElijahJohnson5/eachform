import { describe, expect, it } from 'vitest';

import { menusOutline } from './outline-menus.ts';
import { MENU, PROFILE, navigationHost, navigationPlan } from './plan/test-navigation.ts';

describe('menusOutline', () => {
  it('lists the menu with its entries in the host’s order and the draft’s arrangement', () => {
    const host = navigationHost();
    const [menu] = menusOutline(navigationPlan(host), host.catalog);
    expect(menu).toEqual({
      name: MENU,
      label: 'The main menu',
      entries: [
        { id: 'jobs', label: 'Jobs', reserved: true },
        { id: 'customers', label: 'Customers', reserved: false },
        { id: 'team', label: 'Team', reserved: false },
        { id: 'reports', label: 'Reports', reserved: false },
        { id: 'customize', label: 'Customize', reserved: true },
      ],
      pages: true,
      profile: PROFILE,
    });
  });

  it('has the usual menu without an arrangement, and nothing for a menu not offered', () => {
    const host = navigationHost(undefined, { pages: false });
    const { navigation: _menu, ...plan } = navigationPlan(host);
    expect(menusOutline(plan, host.catalog)[0]).toMatchObject({ pages: false, profile: null });
    const hidden = navigationHost((catalog) => {
      const slot = catalog.capabilities[`slot:${MENU}`];
      if (slot?.kind === 'slot') slot.authorable = false;
    });
    expect(menusOutline(plan, hidden.catalog)).toEqual([]);
  });
});

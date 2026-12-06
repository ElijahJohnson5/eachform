import { describe, expect, it } from 'vitest';

import { arrangesOnly, profileToSave } from './menu-save.ts';
import type { DraftContent } from './menu-save.ts';
import type { MenuOutline } from './types.ts';

const MENU = 'app.navigation';
const PROFILE = { items: [{ entry: 'team' }] };
const USUAL = { items: [{ entry: 'customers' }] };

const outline = (name: string, profile: MenuOutline['profile']): MenuOutline => ({
  name,
  label: 'The main menu',
  entries: [{ id: 'team', label: 'Team', reserved: false }],
  pages: true,
  profile,
});

function view(
  pages: number,
  menus: readonly MenuOutline[] = [outline(MENU, PROFILE)],
  regions = 0,
): DraftContent {
  const page = { id: 'p', slug: 'p', title: 'P', tree: {}, navigation: null };
  const preview = {
    feature: 'studio-tenant-1',
    pages: Array.from({ length: pages }, () => page),
    fixtures: null,
    // The preview lists the menu's own tree as a region too.
    regions: [
      { region: MENU, id: 'app-navigation', tree: {} },
      ...Array.from({ length: regions }, () => ({ region: 'r', id: 'x', tree: {} })),
    ],
  };
  return { draft: { preview }, installed: null, menus };
}

describe('what Save menu sends for the usual order', () => {
  it('keeps an empty arrangement in a customization that only arranges this menu', () => {
    expect(arrangesOnly(view(0), MENU)).toBe(true);
    expect(profileToSave(view(0), MENU, null, USUAL)).toBe(USUAL);
  });

  it('drops the menu when the customization does something else too', () => {
    expect(profileToSave(view(1), MENU, null, USUAL)).toBeNull();
    expect(profileToSave(view(0, undefined, 1), MENU, null, USUAL)).toBeNull();
    const two = [outline(MENU, PROFILE), outline('app.footer', PROFILE)];
    expect(profileToSave(view(0, two), MENU, null, USUAL)).toBeNull();
  });

  it('sends any other arrangement as it is', () => {
    expect(profileToSave(view(0), MENU, PROFILE, USUAL)).toBe(PROFILE);
  });
});

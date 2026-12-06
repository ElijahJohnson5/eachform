// Menus in the browser (ADR-0041): the resolved menu as the host gave it, and Studio's draft
// arrangement in place, over only the links the host shows this admin.
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { draftOverride } from './draft-override.ts';
import type { DraftOverride } from './draft-override.ts';
import { useMenuBasis } from './navigation-basis.ts';
import { useNavigationMenu } from './navigation-menu.ts';
import type { ResolvedNavigationMenu } from './navigation-menu.ts';

const link = (key: string, label: string, reserved = false) => ({
  kind: 'link' as const,
  link: { key, label, href: `/${label.toLowerCase()}`, reserved },
});

const RESOLVED: ResolvedNavigationMenu = {
  menu: 'app.navigation',
  status: 'default',
  items: [link('entry:jobs', 'Jobs', true), link('entry:team', 'Team'), link('page:gear', 'Gear')],
  preview: {
    definition: {
      entries: [
        { id: 'jobs', reserved: true },
        { id: 'team', reserved: false },
        { id: 'billing', reserved: false },
      ],
    },
    entries: [
      { key: 'entry:jobs', label: 'Jobs', href: '/jobs' },
      { key: 'entry:team', label: 'Team', href: '/team' },
    ],
    pages: [{ key: 'page:gear', label: 'Gear', href: '/gear' }],
    profile: null,
  },
};

function override(menus: DraftOverride['menus']): DraftOverride {
  return {
    id: 'conversation-1',
    feature: 'team-menu',
    slugs: [],
    label: 'Draft 2',
    note: 'Real data',
    client: { fetchSlot: async () => ({ panels: [] }) },
    ...(menus === undefined ? {} : { menus }),
  };
}

afterEach(() => {
  draftOverride.clear();
  cleanup();
});

const keys = (items: ReturnType<typeof useNavigationMenu>['items']) =>
  items.map((item) =>
    item.kind === 'link' ? item.link.key : `${item.label}[${item.links.map((l) => l.key).join()}]`,
  );

describe('useNavigationMenu', () => {
  it('shows the resolved menu when Studio previews nothing', () => {
    const { result } = renderHook(() => useNavigationMenu(RESOLVED));
    expect(result.current).toEqual({ items: RESOLVED.items, draft: null });
  });

  it("lays the menu out with Studio's draft, adding no link the host does not show", () => {
    const { result } = renderHook(() => useNavigationMenu(RESOLVED));
    act(() =>
      draftOverride.set(
        override({
          'app.navigation': {
            profile: {
              items: [{ group: 'Tools', items: [{ page: 'gear' }, { entry: 'billing' }] }],
              hidden: [{ entry: 'team' }],
            },
          },
        }),
      ),
    );
    expect(keys(result.current.items)).toEqual(['entry:jobs', 'Tools[page:gear]']);
    expect(result.current.draft).toBe('Draft 2');
    act(() => draftOverride.clear('conversation-1'));
    expect(result.current.draft).toBeNull();
  });

  it('ignores a draft for another menu, and without a preview basis', () => {
    const { preview: _basis, ...bare } = RESOLVED;
    const { result } = renderHook(() => useNavigationMenu(bare));
    act(() => draftOverride.set(override({ 'app.navigation': { profile: { items: [] } } })));
    expect(result.current.items).toBe(RESOLVED.items);
    const other = renderHook(() => useNavigationMenu(RESOLVED));
    act(() => draftOverride.set(override({ 'other.menu': { profile: { items: [] } } })));
    expect(other.result.current.draft).toBeNull();
  });

  it('tells Studio in this tab what the admin’s menu shows, while it is on screen', () => {
    const studio = renderHook(() => useMenuBasis('app.navigation'));
    expect(studio.result.current).toBeNull();
    const menu = renderHook(() => useNavigationMenu(RESOLVED));
    expect(studio.result.current?.pages).toEqual(RESOLVED.preview?.pages);
    expect(studio.result.current?.profile).toBeNull();
    menu.unmount();
    expect(studio.result.current).toBeNull();
    // People who do not use Studio get no basis, so there is nothing to tell.
    const { preview: _basis, ...bare } = RESOLVED;
    renderHook(() => useNavigationMenu(bare));
    expect(studio.result.current).toBeNull();
  });
});

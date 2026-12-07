import type { ResolvedNavigationMenu } from '@eachform/react';
import { BlocksIcon, FileClockIcon } from 'lucide-react';
import { describe, expect, it } from 'vitest';

import { menuHref, menuSections } from './console-menu.ts';

const reserved = [
  { key: 'entry:settings', label: 'Settings', href: '/settings', reserved: true },
  { key: 'entry:members', label: 'Members', href: '/members', reserved: true },
  { key: 'entry:credentials', label: 'Credentials', href: '/tokens', reserved: true },
].map((link) => ({ kind: 'link' as const, link }));

// What the server shares for a profile that renames, groups and hides (tests/console_layout.rs).
const customized: ResolvedNavigationMenu = {
  menu: 'console.main',
  status: 'customized',
  items: [
    {
      kind: 'link',
      link: {
        key: 'page:release-notes',
        label: 'Notes',
        href: '/custom/release-notes',
        reserved: false,
      },
    },
    {
      kind: 'group',
      label: 'Records',
      links: [
        {
          key: 'entry:audit-log',
          label: 'History',
          href: '/audit',
          reserved: false,
          ownLabel: 'Audit log',
        },
      ],
    },
    ...reserved,
  ],
};

describe('menuSections', () => {
  it('keeps the profile order and groups, and leaves reserved entries to the Settings section', () => {
    const sections = menuSections(customized, 'acme', '/orgs/acme/custom/release-notes');
    expect(sections.map((section) => section.label)).toEqual([undefined, 'Records']);
    expect(sections[0]?.links).toEqual([
      {
        label: 'Notes',
        href: '/orgs/acme/custom/release-notes',
        icon: BlocksIcon,
        current: true,
        note: 'feature page',
      },
    ]);
    expect(sections[1]?.links).toEqual([
      {
        label: 'History',
        href: '/orgs/acme/audit',
        icon: FileClockIcon,
        current: false,
        note: 'Audit log, renamed by a feature',
      },
    ]);
  });

  it('marks Applications current only on the organization page itself', () => {
    const menu: ResolvedNavigationMenu = {
      menu: 'console.main',
      status: 'default',
      items: [
        {
          kind: 'link',
          link: { key: 'entry:applications', label: 'Applications', href: '/', reserved: false },
        },
        ...reserved,
      ],
    };
    expect(menuSections(menu, 'acme', '/orgs/acme')[0]?.links[0]?.current).toBe(true);
    expect(menuSections(menu, 'acme', '/orgs/acme/members')[0]?.links[0]?.current).toBe(false);
  });

  it('builds Console URLs for menu hrefs', () => {
    expect(menuHref('acme', '/')).toBe('/orgs/acme');
    expect(menuHref('a b', '/custom/x')).toBe('/orgs/a%20b/custom/x');
  });
});

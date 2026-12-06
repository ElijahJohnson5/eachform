import { describe, expect, it } from 'vitest';

import { isCurrent, linksOf, menuLayout, navGroups } from './nav-groups.ts';

const pages = (...labels: string[]) =>
  labels.map((label, i) => ({ href: `/custom/p${String(i)}`, label }));

const link = (label: string, reserved = false) => ({
  kind: 'link' as const,
  link: { key: `entry:${label}`, label, href: `/${label.toLowerCase()}`, reserved },
});

describe('the header navigation', () => {
  it('keeps a few short feature pages beside Jobs', () => {
    const three = pages('Equipment', 'Issue queue', 'Crews');
    expect(navGroups(three)).toEqual({ inline: three, more: [] });
    expect(navGroups([])).toEqual({ inline: [], more: [] });
  });

  it('puts the rest under More, in order, by count and by label length', () => {
    const five = pages('Equipment', 'Issue queue', 'Crews', 'Reviews', 'Inspections');
    expect(navGroups(five)).toEqual({ inline: five.slice(0, 3), more: five.slice(3) });
    // A long label goes under More rather than wrapping the header.
    const long = pages('Equipment', 'Equipment needing attention', 'Issue queue');
    expect(navGroups(long)).toEqual({ inline: long.slice(0, 1), more: long.slice(1) });
  });

  it('marks the page you are on, and pages under it', () => {
    expect(isCurrent('/jobs', '/jobs')).toBe(true);
    expect(isCurrent('/jobs', '/jobs/123')).toBe(true);
    expect(isCurrent('/custom/crew', '/custom/crew-workspace')).toBe(false);
  });

  it('lays the arranged menu out around its reserved entries, groups as menus', () => {
    const layout = menuLayout([
      link('Jobs', true),
      link('Team'),
      {
        kind: 'group',
        label: 'Tools',
        links: [{ key: 'page:gear', label: 'Gear', href: '/custom/gear', reserved: false }],
      },
      link('Customize', true),
    ]);
    expect(layout.leading).toEqual([{ href: '/jobs', label: 'Jobs' }]);
    expect(layout.trailing).toEqual([{ href: '/customize', label: 'Customize' }]);
    expect(layout.items.map((item) => `${item.kind}:${item.label}`)).toEqual([
      'link:Team',
      'group:Tools',
    ]);
    expect(linksOf(layout.items).map((l) => l.label)).toEqual(['Team', 'Gear']);
    expect(menuLayout([link('Jobs', true)])).toEqual({
      leading: [{ href: '/jobs', label: 'Jobs' }],
      items: [],
      trailing: [],
    });
  });
});

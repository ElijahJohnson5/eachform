import { describe, expect, it } from 'vitest';

import type { MenuProfile, UiTree } from './generated/types.ts';
import { arrangeMenu, menuTreeProblems } from './menu-tree.ts';
import type { ArrangedItem, MenuCandidate } from './menu-tree.ts';

const DEFINITION = {
  entries: [
    { id: 'jobs', label: 'Jobs', reserved: true as const },
    { id: 'team', label: 'Team' },
    { id: 'customers', label: 'Customers' },
    { id: 'customize', label: 'Customize', reserved: true as const },
  ],
};

const entry = (id: string, label: string): [string, MenuCandidate] => [
  `entry:${id}`,
  { key: `entry:${id}`, label, href: `/${id}` },
];
const page = (slug: string, label: string): MenuCandidate => ({
  key: `page:${slug}`,
  label,
  href: `/custom/${slug}`,
});

const ADMIN = new Map([
  entry('jobs', 'Jobs'),
  entry('team', 'Team'),
  entry('customers', 'Customers'),
  entry('customize', 'Customize'),
]);
const TECHNICIAN = new Map([entry('jobs', 'Jobs'), entry('customers', 'Customers')]);
const PAGES = [page('scheduled-jobs', 'Scheduled jobs'), page('equipment', 'Equipment')];

/** An arrangement as labels, a group as `Label[a, b]`. */
function labels(items: readonly ArrangedItem[]): string[] {
  return items.map((item) =>
    item.kind === 'link'
      ? item.link.label
      : `${item.label}[${item.links.map((link) => link.label).join(', ')}]`,
  );
}

const TOOLS: MenuProfile = {
  items: [
    { page: 'equipment' },
    { group: 'Tools', items: [{ entry: 'team', label: 'Crew' }, { entry: 'customers' }] },
  ],
  hidden: [{ page: 'scheduled-jobs' }],
};

describe('arrangeMenu', () => {
  it('is the host order without a profile: reserved entries lead and trail', () => {
    const items = arrangeMenu({
      definition: DEFINITION,
      entries: ADMIN,
      pages: PAGES,
      profile: null,
    });
    expect(labels(items)).toEqual([
      'Jobs',
      'Team',
      'Customers',
      'Scheduled jobs',
      'Equipment',
      'Customize',
    ]);
  });

  it('orders, renames, groups and hides what the profile names', () => {
    const items = arrangeMenu({
      definition: DEFINITION,
      entries: ADMIN,
      pages: PAGES,
      profile: TOOLS,
    });
    expect(labels(items)).toEqual(['Jobs', 'Equipment', 'Tools[Crew, Customers]', 'Customize']);
    const group = items[2];
    expect(group?.kind === 'group' ? group.links[0]?.ownLabel : undefined).toBe('Team');
  });

  it('never shows a link the host would not show this person', () => {
    const items = arrangeMenu({
      definition: DEFINITION,
      entries: TECHNICIAN,
      pages: [],
      profile: TOOLS,
    });
    expect(labels(items)).toEqual(['Jobs', 'Tools[Customers]']);
  });

  it('drops a group with nothing this person may see', () => {
    const items = arrangeMenu({
      definition: DEFINITION,
      entries: new Map([entry('jobs', 'Jobs')]),
      pages: [],
      profile: TOOLS,
    });
    expect(labels(items)).toEqual(['Jobs']);
  });

  it('keeps links the profile does not name in their usual place after its items', () => {
    const items = arrangeMenu({
      definition: DEFINITION,
      entries: ADMIN,
      pages: [...PAGES, page('issues', 'Issues')],
      profile: { items: [{ entry: 'customers', label: 'Clients' }] },
    });
    expect(labels(items)).toEqual([
      'Jobs',
      'Clients',
      'Team',
      'Scheduled jobs',
      'Equipment',
      'Issues',
      'Customize',
    ]);
  });

  it('ignores a reserved entry a profile names (it keeps its place, label and visibility)', () => {
    const items = arrangeMenu({
      definition: DEFINITION,
      entries: ADMIN,
      pages: [],
      profile: { items: [{ entry: 'team' }], hidden: [{ entry: 'customize' }, { entry: 'jobs' }] },
    });
    expect(labels(items)).toEqual(['Jobs', 'Team', 'Customers', 'Customize']);
  });
});

const tree = (root: UiTree['root']): UiTree => ({ protocol: 1, data: {}, root });

describe('menuTreeProblems', () => {
  const rules = { entries: DEFINITION.entries, pages: 'custom.page' };

  it('passes a profile of customizable entries and pages', () => {
    expect(menuTreeProblems(tree({ type: 'menu', ...TOOLS }), rules)).toEqual([]);
  });

  it('refuses reserved and unknown entries, and pages on a menu without them', () => {
    expect(
      menuTreeProblems(
        tree({ type: 'menu', items: [{ entry: 'jobs' }, { entry: 'reports' }] }),
        rules,
      ),
    ).toEqual([
      'entry `jobs` is reserved: a profile cannot move, rename or hide it',
      'the menu has no entry `reports`',
    ]);
    expect(
      menuTreeProblems(tree({ type: 'menu', items: [{ page: 'equipment' }] }), {
        entries: DEFINITION.entries,
      }),
    ).toEqual(['the menu lists no feature pages, so page `equipment` cannot be placed']);
  });

  it('keeps menu profiles and menus to each other', () => {
    expect(menuTreeProblems(tree({ type: 'menu', ...TOOLS }), undefined)).toEqual([
      'only a menu takes a menu profile',
    ]);
    expect(menuTreeProblems(tree({ type: 'text', value: 'Hi' }), rules)).toEqual([
      'a menu takes only a menu profile',
    ]);
  });
});

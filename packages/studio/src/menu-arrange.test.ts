import { describe, expect, it } from 'vitest';

import {
  arrangementOf,
  arrangementProblems,
  dropLink,
  freshGroupName,
  groupLink,
  hideLink,
  menuParts,
  moveGroup,
  moveLink,
  profileOf,
  renameGroup,
  renameLink,
  showLink,
  ungroup,
  usualArrangement,
  usualProfile,
} from './menu-arrange.ts';
import type { MenuArrangement } from './menu-arrange.ts';
import type { MenuOutline } from './types.ts';

const MENU: MenuOutline = {
  name: 'app.navigation',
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
const PAGES = [
  { key: 'page:equipment', label: 'Equipment', href: '/custom/equipment' },
  { key: 'page:scheduled-jobs', label: 'Scheduled jobs', href: '/custom/scheduled-jobs' },
];
const parts = menuParts(MENU, PAGES);
const usual = usualArrangement(parts);

const link = (l: { key: string; label?: string }) =>
  `${l.key.split(':')[1]}${l.label ? `=${l.label}` : ''}`;

/** Rows as text: `a b [Tools: c d]`, a renamed link as `key=Label`. */
const said = (arrangement: MenuArrangement): string =>
  arrangement.rows
    .map((row) =>
      row.kind === 'group' ? `[${row.name}: ${row.links.map(link).join(' ')}]` : link(row),
    )
    .join(' ');

describe('the menu editor’s model', () => {
  it('keeps reserved entries out of it, with the organization’s pages after the host’s', () => {
    expect(parts.leading.map((c) => c.label)).toEqual(['Jobs']);
    expect(parts.trailing.map((c) => c.label)).toEqual(['Customize']);
    expect(said(usual)).toBe('customers team equipment scheduled-jobs');
    // A page the arrangement names but the admin’s page does not list keeps a readable name.
    const named = menuParts({ ...MENU, profile: { items: [{ page: 'crew-board' }] } }, []);
    expect(named.customizable.at(-1)).toEqual({
      key: 'page:crew-board',
      label: 'Crew board',
      reserved: false,
    });
  });

  it('moves a link past its neighbours, into a group it meets and out at the group’s edge', () => {
    const grouped = groupLink(usual, 'page:equipment', 'Tools', 'g1');
    expect(grouped && said(grouped)).toBe('customers team [Tools: equipment] scheduled-jobs');
    if (grouped === null) return;
    const intoGroup = moveLink(grouped, 'page:scheduled-jobs', -1);
    expect(said(intoGroup)).toBe('customers team [Tools: equipment scheduled-jobs]');
    const outAgain = moveLink(moveLink(intoGroup, 'page:scheduled-jobs', 1), 'entry:team', 1);
    expect(said(outAgain)).toBe('customers [Tools: team equipment] scheduled-jobs');
    expect(said(moveLink(outAgain, 'entry:team', -1))).toBe(
      'customers team [Tools: equipment] scheduled-jobs',
    );
    expect(said(moveLink(usual, 'entry:customers', -1))).toBe(said(usual));
    expect(said(moveGroup(grouped, 'g1', -1))).toBe(
      'customers [Tools: equipment] team scheduled-jobs',
    );
  });

  it('hides, shows, renames, groups and takes groups apart', () => {
    const hidden = hideLink(usual, 'entry:team');
    expect(said(hidden)).toBe('customers equipment scheduled-jobs');
    expect(hidden.hidden).toEqual(['entry:team']);
    expect(said(showLink(hidden, 'entry:team'))).toBe('customers equipment scheduled-jobs team');
    const renamed = renameLink(usual, 'page:equipment', ' Gear ', 'Equipment');
    expect(said(renamed)).toBe('customers team equipment=Gear scheduled-jobs');
    expect(said(renameLink(renamed, 'page:equipment', 'Equipment', 'Equipment'))).toBe(said(usual));
    const grouped = groupLink(usual, 'entry:team', freshGroupName(usual), 'g1');
    if (grouped === null) throw new Error('no group');
    expect(said(renameGroup(grouped, 'g1', 'Office'))).toBe(
      'customers [Office: team] equipment scheduled-jobs',
    );
    expect(said(ungroup(grouped, 'g1'))).toBe(said(usual));
    expect(said(dropLink(grouped, 'entry:customers', { into: 'g1' }))).toBe(
      '[Tools: team customers] equipment scheduled-jobs',
    );
    expect(said(dropLink(grouped, 'page:equipment', { before: 'entry:team' }))).toBe(
      'customers [Tools: equipment team] scheduled-jobs',
    );
    expect(said(dropLink(usual, 'page:scheduled-jobs', { before: 'entry:customers' }))).toBe(
      'scheduled-jobs customers team equipment',
    );
  });

  it('saves the shortest profile that lays the menu out the same way', () => {
    expect(profileOf(parts, usual)).toBeNull();
    const first = dropLink(usual, 'page:equipment', { before: 'entry:customers' });
    expect(profileOf(parts, first)).toEqual({ items: [{ page: 'equipment' }] });
    const tools = groupLink(first, 'entry:team', 'Tools', 'g1');
    if (tools === null) throw new Error('no group');
    const full = hideLink(
      renameLink(tools, 'entry:customers', 'Clients', 'Customers'),
      'page:scheduled-jobs',
    );
    expect(profileOf(parts, full)).toEqual({
      items: [
        { page: 'equipment' },
        { entry: 'customers', label: 'Clients' },
        { group: 'Tools', items: [{ entry: 'team' }] },
      ],
      hidden: [{ page: 'scheduled-jobs' }],
    });
    // And reads back as it was saved.
    expect(said(arrangementOf(parts, profileOf(parts, full)))).toBe(said(full));
  });

  it('says in plain words what the menu can’t take', () => {
    const grouped = groupLink(usual, 'entry:team', 'Tools', 'g1');
    const twice = grouped && groupLink(grouped, 'entry:customers', 'tools', 'g2');
    expect(twice && arrangementProblems(twice)).toEqual([
      'Two groups are called “Tools”; rename one.',
    ]);
    const long = renameLink(usual, 'entry:team', 'A name far too long for any menu bar', 'Team');
    expect(arrangementProblems(long)[0]).toMatch(/too long for the menu/);
    expect(arrangementProblems(usual)).toEqual([]);
  });

  it('says the usual order as the shortest arrangement that still names a link', () => {
    const named = usualProfile(parts);
    expect(named).toEqual({ items: [{ entry: 'customers' }] });
    expect(arrangementOf(parts, named)).toEqual(usual);
    expect(profileOf(parts, arrangementOf(parts, named))).toBeNull();
    expect(usualProfile(menuParts({ ...MENU, entries: MENU.entries.slice(0, 1) }, []))).toBeNull();
  });
});

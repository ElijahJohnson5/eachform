// The menu editor's model (ADR-0041): the links of a host menu the organization may arrange, in
// order, some in named groups, some hidden, with the names it gave them. Reserved entries are not
// in it (they keep their place). Every change returns a new menu; `profileOf` turns it into the
// shortest profile that lays the menu out the same way. Pure.

import { arrangeMenu } from '@eachform/react';
import type { ArrangedItem, MenuCandidate, MenuProfile } from '@eachform/react';

import type { MenuOutline } from './types.ts';

/** Most groups, links in a group, top-level items and characters of a name (the protocol's). */
export const MENU_LIMITS = { groups: 6, groupItems: 16, items: 24, label: 32 } as const;

/** A link: `entry:<id>` or `page:<slug>`, with the name the organization gave it, if any. */
export interface MenuLinkItem {
  readonly key: string;
  readonly label?: string;
}

export type MenuRow =
  | ({ readonly kind: 'link' } & MenuLinkItem)
  | {
      readonly kind: 'group';
      /** Stable while editing (names change). */
      readonly id: string;
      readonly name: string;
      readonly links: readonly MenuLinkItem[];
    };

export interface MenuArrangement {
  readonly rows: readonly MenuRow[];
  /** Hidden links, in the order they were hidden. */
  readonly hidden: readonly string[];
}

/** A link the editor can show: a host entry or one of the organization's pages. */
export interface MenuChoice {
  readonly key: string;
  /** Its own name (the host's, or the page's). */
  readonly label: string;
  readonly reserved: boolean;
}

/** What the editor works over: the menu's entries and the organization's pages. */
export interface MenuParts {
  readonly leading: readonly MenuChoice[];
  readonly customizable: readonly MenuChoice[];
  readonly trailing: readonly MenuChoice[];
}

const slugWords = (slug: string): string => {
  const words = slug.replaceAll('-', ' ');
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};

/**
 * The menu's parts: its reserved entries before and after, and in between its other entries and
 * the organization's pages (`pages`: what the admin's page shows; else those the profile names).
 */
export function menuParts(menu: MenuOutline, pages: readonly MenuCandidate[] | null): MenuParts {
  const first = menu.entries.findIndex((entry) => !entry.reserved);
  const leading = menu.entries.slice(0, first === -1 ? menu.entries.length : first);
  const rest = menu.entries.slice(leading.length);
  const named = menu.profile ? profileKeys(menu.profile).filter((k) => k.startsWith('page:')) : [];
  const own: MenuChoice[] = menu.pages
    ? (pages ?? []).map((page) => ({ key: page.key, label: page.label, reserved: false }))
    : [];
  for (const key of named) {
    if (!own.some((page) => page.key === key)) {
      own.push({ key, label: slugWords(key.slice('page:'.length)), reserved: false });
    }
  }
  return {
    leading: leading.map(choice),
    customizable: [...rest.filter((e) => !e.reserved).map(choice), ...own],
    trailing: rest.filter((e) => e.reserved).map(choice),
  };
}

const choice = (entry: MenuOutline['entries'][number]): MenuChoice => ({
  key: `entry:${entry.id}`,
  label: entry.label,
  reserved: entry.reserved,
});

const keyOf = (link: { entry: string } | { page: string }): string =>
  'entry' in link ? `entry:${link.entry}` : `page:${link.page}`;

function profileKeys(profile: MenuProfile): string[] {
  return [
    ...profile.items.flatMap((item) => ('group' in item ? item.items : [item]).map(keyOf)),
    ...(profile.hidden ?? []).map(keyOf),
  ];
}

const linkItem = (link: { label?: string } & ({ entry: string } | { page: string })) =>
  link.label === undefined ? { key: keyOf(link) } : { key: keyOf(link), label: link.label };

/** The usual menu: every customizable link in the host's order, nothing grouped or hidden. */
export function usualArrangement(parts: MenuParts): MenuArrangement {
  return { rows: parts.customizable.map((c) => ({ kind: 'link', key: c.key })), hidden: [] };
}

/** The menu as `profile` arranges it (links the menu no longer has are left out). */
export function arrangementOf(parts: MenuParts, profile: MenuProfile | null): MenuArrangement {
  if (profile === null) return usualArrangement(parts);
  const known = new Set(parts.customizable.map((c) => c.key));
  const rows: MenuRow[] = [];
  const seen = new Set<string>();
  const keep = (key: string) => known.has(key) && !seen.has(key) && seen.add(key) !== undefined;
  profile.items.forEach((item, index) => {
    if ('group' in item) {
      const links = item.items.filter((l) => keep(keyOf(l))).map(linkItem);
      if (links.length > 0) rows.push({ kind: 'group', id: `g${index}`, name: item.group, links });
    } else if (keep(keyOf(item))) {
      rows.push({ kind: 'link', ...linkItem(item) });
    }
  });
  const hidden = (profile.hidden ?? []).map(keyOf).filter(keep);
  for (const unnamed of parts.customizable) {
    if (!seen.has(unnamed.key)) rows.push({ kind: 'link', key: unnamed.key });
  }
  return { rows, hidden };
}

type ProfileLink = MenuProfile['items'][number] & ({ entry: string } | { page: string });

function asLink(item: MenuLinkItem): ProfileLink {
  const at = item.key.indexOf(':');
  const name = item.key.slice(at + 1);
  const base = item.key.slice(0, at) === 'entry' ? { entry: name } : { page: name };
  return item.label === undefined ? base : { ...base, label: item.label };
}

function nonEmpty<T>(items: readonly T[]): [T, ...T[]] | null {
  const [first, ...rest] = items;
  return first === undefined ? null : [first, ...rest];
}

/** A profile naming every link of `arrangement`, in its order. */
function fullProfile(arrangement: MenuArrangement): MenuProfile {
  const items = arrangement.rows.flatMap((row): MenuProfile['items'] => {
    if (row.kind !== 'group') return [asLink(row)];
    const links = nonEmpty(row.links.map(asLink));
    return links === null ? [] : [{ group: row.name, items: links }];
  });
  const hidden = nonEmpty(arrangement.hidden.map((key) => asLink({ key })));
  return hidden === null ? { items } : { items, hidden };
}

/**
 * The shortest profile that still names a link and lays the menu out as usual: its first
 * customizable link, first (`null` when it has none).
 */
export function usualProfile(parts: MenuParts): MenuProfile | null {
  const [first] = fullProfile(usualArrangement(parts)).items;
  return first === undefined ? null : { items: [first] };
}

const candidate = (c: MenuChoice): MenuCandidate => ({ key: c.key, label: c.label, href: c.key });

/** What `profile` shows, as comparable keys (everyone sees every link). */
function laidOut(parts: MenuParts, profile: MenuProfile | null): string {
  const all = [...parts.leading, ...parts.customizable, ...parts.trailing];
  const entries = new Map(
    all.filter((c) => c.key.startsWith('entry:')).map((c) => [c.key, candidate(c)]),
  );
  const pages = all.filter((c) => c.key.startsWith('page:')).map(candidate);
  const definition = {
    entries: [...parts.leading, ...parts.customizable, ...parts.trailing]
      .filter((c) => c.key.startsWith('entry:'))
      .map((c) => ({ id: c.key.slice('entry:'.length), reserved: c.reserved })),
  };
  const items: ArrangedItem[] = arrangeMenu({ definition, entries, pages, profile });
  return JSON.stringify(
    items.map((item) =>
      item.kind === 'link'
        ? [item.link.key, item.link.label]
        : [item.label, item.links.map((l) => [l.key, l.label])],
    ),
  );
}

/**
 * The shortest profile that lays the menu out as `arrangement` does (`null`: the usual menu):
 * links at the end already in their usual order are left for the host to place.
 */
export function profileOf(parts: MenuParts, arrangement: MenuArrangement): MenuProfile | null {
  const target = laidOut(parts, fullProfile(arrangement));
  if (target === laidOut(parts, null)) return null;
  let rows = [...arrangement.rows];
  while (rows.length > 0) {
    const last = rows.at(-1);
    if (last === undefined || last.kind !== 'link' || last.label !== undefined) break;
    const shorter = { ...arrangement, rows: rows.slice(0, -1) };
    if (laidOut(parts, fullProfile(shorter)) !== target) break;
    rows = shorter.rows.slice();
  }
  return fullProfile({ ...arrangement, rows });
}

export function sameArrangement(a: MenuArrangement, b: MenuArrangement): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Where a link is: its row, and its place in a group when it is in one. */
export function findLink(
  arrangement: MenuArrangement,
  key: string,
): { readonly row: number; readonly member: number | null } | null {
  for (const [row, item] of arrangement.rows.entries()) {
    if (item.kind === 'link' && item.key === key) return { row, member: null };
    if (item.kind === 'group') {
      const member = item.links.findIndex((link) => link.key === key);
      if (member !== -1) return { row, member };
    }
  }
  return null;
}

function linkAt(arrangement: MenuArrangement, key: string): MenuLinkItem | null {
  const at = findLink(arrangement, key);
  if (at === null) return null;
  const row = arrangement.rows[at.row];
  if (row === undefined) return null;
  return row.kind === 'link' ? row : (row.links[at.member ?? -1] ?? null);
}

/** `arrangement` without link `key` (groups it empties go too). */
function without(arrangement: MenuArrangement, key: string): MenuArrangement {
  const rows = arrangement.rows.flatMap((row): MenuRow[] => {
    if (row.kind === 'link') return row.key === key ? [] : [row];
    const links = row.links.filter((link) => link.key !== key);
    return links.length === 0 ? [] : [{ ...row, links }];
  });
  return { rows, hidden: arrangement.hidden.filter((hidden) => hidden !== key) };
}

const rowOf = (link: MenuLinkItem): MenuRow =>
  link.label === undefined
    ? { kind: 'link', key: link.key }
    : { kind: 'link', key: link.key, label: link.label };

/**
 * Moves link `key` one step up (`-1`) or down (`1`) in reading order: past its neighbour, into
 * a group it meets (as its last or first link), or out of the group it is in at the group's edge.
 */
export function moveLink(arrangement: MenuArrangement, key: string, step: -1 | 1): MenuArrangement {
  const at = findLink(arrangement, key);
  const link = linkAt(arrangement, key);
  if (at === null || link === null) return arrangement;
  const rows = [...arrangement.rows];
  const row = rows[at.row];
  if (row?.kind === 'group' && at.member !== null) {
    const links = [...row.links];
    const target = at.member + step;
    if (target >= 0 && target < links.length) {
      links.splice(at.member, 1);
      links.splice(target, 0, link);
      rows[at.row] = { ...row, links };
      return { ...arrangement, rows };
    }
    // Out of the group, just before or after it.
    const rest = row.links.filter((l) => l.key !== key);
    if (rest.length === 0) rows.splice(at.row, 1, rowOf(link));
    else {
      rows.splice(at.row, 1, { ...row, links: rest });
      rows.splice(step === -1 ? at.row : at.row + 1, 0, rowOf(link));
    }
    return { ...arrangement, rows };
  }
  const next = rows[at.row + step];
  if (next === undefined) return arrangement;
  if (next.kind === 'group') {
    if (next.links.length >= MENU_LIMITS.groupItems) {
      rows.splice(at.row, 1);
      rows.splice(at.row + step, 0, rowOf(link));
      return { ...arrangement, rows };
    }
    const links = step === -1 ? [...next.links, link] : [link, ...next.links];
    rows[at.row + step] = { ...next, links };
    rows.splice(at.row, 1);
    return { ...arrangement, rows };
  }
  rows[at.row] = next;
  rows[at.row + step] = rowOf(link);
  return { ...arrangement, rows };
}

/** Moves group `id` one row up or down. */
export function moveGroup(arrangement: MenuArrangement, id: string, step: -1 | 1): MenuArrangement {
  const index = arrangement.rows.findIndex((row) => row.kind === 'group' && row.id === id);
  const other = arrangement.rows[index + step];
  const group = arrangement.rows[index];
  if (index === -1 || other === undefined || group === undefined) return arrangement;
  const rows = [...arrangement.rows];
  rows[index] = other;
  rows[index + step] = group;
  return { ...arrangement, rows };
}

/** Where a dragged link goes: before a row, into a group (last), or at the end. */
export type MenuDrop =
  | { readonly before: string }
  | { readonly into: string }
  | { readonly end: true };

const rowKey = (row: MenuRow): string => (row.kind === 'group' ? `group:${row.id}` : row.key);

/** Puts link `key` (on the menu or hidden) where it was dropped. */
export function dropLink(
  arrangement: MenuArrangement,
  key: string,
  drop: MenuDrop,
): MenuArrangement {
  const link = linkAt(arrangement, key) ?? { key };
  const rest = without(arrangement, key);
  const rows = [...rest.rows];
  if ('into' in drop) {
    const index = rows.findIndex((row) => row.kind === 'group' && row.id === drop.into);
    const group = rows[index];
    if (group?.kind !== 'group' || group.links.length >= MENU_LIMITS.groupItems) return arrangement;
    rows[index] = { ...group, links: [...group.links, link] };
    return { ...rest, rows };
  }
  // Before a link in a group: into that group, there.
  const member = 'before' in drop ? findLink(rest, drop.before) : null;
  const holder = member === null ? undefined : rows[member.row];
  if (member && member.member !== null && holder?.kind === 'group') {
    if (holder.links.length >= MENU_LIMITS.groupItems) return arrangement;
    const links = [...holder.links];
    links.splice(member.member, 0, link);
    rows[member.row] = { ...holder, links };
    return { ...rest, rows };
  }
  const index = 'before' in drop ? rows.findIndex((row) => rowKey(row) === drop.before) : -1;
  rows.splice(index === -1 ? rows.length : index, 0, rowOf(link));
  return { ...rest, rows };
}

/** Moves a whole group before another row, or to the end. */
export function dropGroup(
  arrangement: MenuArrangement,
  id: string,
  drop: MenuDrop,
): MenuArrangement {
  const group = arrangement.rows.find((row) => row.kind === 'group' && row.id === id);
  if (group === undefined || 'into' in drop) return arrangement;
  const rows = arrangement.rows.filter((row) => row !== group);
  const index = 'before' in drop ? rows.findIndex((row) => rowKey(row) === drop.before) : -1;
  rows.splice(index === -1 ? rows.length : index, 0, group);
  return { ...arrangement, rows };
}

export function hideLink(arrangement: MenuArrangement, key: string): MenuArrangement {
  if (findLink(arrangement, key) === null) return arrangement;
  const rest = without(arrangement, key);
  return { ...rest, hidden: [...rest.hidden, key] };
}

/** Shows a hidden link again, last. */
export function showLink(arrangement: MenuArrangement, key: string): MenuArrangement {
  if (!arrangement.hidden.includes(key)) return arrangement;
  return dropLink(arrangement, key, { end: true });
}

/** Names link `key` (`null` or its own name: its own name again). */
export function renameLink(
  arrangement: MenuArrangement,
  key: string,
  label: string | null,
  own: string,
): MenuArrangement {
  const name = label?.trim() ?? '';
  const named = (link: MenuLinkItem): MenuLinkItem =>
    link.key !== key ? link : name === '' || name === own ? { key } : { key, label: name };
  return {
    ...arrangement,
    rows: arrangement.rows.map((row) =>
      row.kind === 'group'
        ? { ...row, links: row.links.map(named) }
        : { kind: 'link', ...named(row) },
    ),
  };
}

export function renameGroup(
  arrangement: MenuArrangement,
  id: string,
  name: string,
): MenuArrangement {
  const trimmed = name.trim();
  if (trimmed === '') return arrangement;
  return {
    ...arrangement,
    rows: arrangement.rows.map((row) =>
      row.kind === 'group' && row.id === id ? { ...row, name: trimmed } : row,
    ),
  };
}

const groupCount = (arrangement: MenuArrangement): number =>
  arrangement.rows.filter((row) => row.kind === 'group').length;

/** A name for a new group not taken yet: "Tools", "More tools", "Group 3"... */
export function freshGroupName(arrangement: MenuArrangement): string {
  const taken = new Set(
    arrangement.rows.flatMap((row) => (row.kind === 'group' ? [row.name.toLowerCase()] : [])),
  );
  for (const name of ['Tools', 'More', 'Office', 'Records']) {
    if (!taken.has(name.toLowerCase())) return name;
  }
  return `Group ${groupCount(arrangement) + 1}`;
}

/** Puts link `key` in a new group of its own where it is (`null` when no more groups fit). */
export function groupLink(
  arrangement: MenuArrangement,
  key: string,
  name: string,
  id: string,
): MenuArrangement | null {
  const at = findLink(arrangement, key);
  const link = linkAt(arrangement, key);
  if (at === null || link === null || groupCount(arrangement) >= MENU_LIMITS.groups) return null;
  const rest = without(arrangement, key);
  const rows = [...rest.rows];
  const group: MenuRow = { kind: 'group', id, name, links: [link] };
  // In a group: the new one goes right after it; else in the link's place.
  const stays = rest.rows.length === arrangement.rows.length;
  rows.splice(stays ? at.row + 1 : at.row, 0, group);
  return { ...rest, rows };
}

/** Takes group `id` apart: its links take its place. */
export function ungroup(arrangement: MenuArrangement, id: string): MenuArrangement {
  return {
    ...arrangement,
    rows: arrangement.rows.flatMap((row) =>
      row.kind === 'group' && row.id === id ? row.links.map(rowOf) : [row],
    ),
  };
}

/** What is wrong with `arrangement` that the menu can't take, in plain words (empty: nothing). */
export function arrangementProblems(arrangement: MenuArrangement): string[] {
  const problems: string[] = [];
  if (arrangement.rows.length > MENU_LIMITS.items) {
    problems.push(`The menu fits ${MENU_LIMITS.items} items; put some in a group.`);
  }
  const names = arrangement.rows.flatMap((row) => (row.kind === 'group' ? [row.name] : []));
  const lower = names.map((name) => name.toLowerCase());
  const twice = names.filter((name, i) => lower.indexOf(name.toLowerCase()) !== i);
  if (twice.length > 0) problems.push(`Two groups are called “${twice[0]}”; rename one.`);
  const long = [
    ...names,
    ...arrangement.rows.flatMap((row) =>
      (row.kind === 'group' ? row.links : [row]).flatMap((link) =>
        link.label ? [link.label] : [],
      ),
    ),
  ].find((name) => name.length > MENU_LIMITS.label);
  if (long !== undefined) {
    problems.push(
      `“${long}” is too long for the menu; keep names to ${MENU_LIMITS.label} letters.`,
    );
  }
  return problems;
}

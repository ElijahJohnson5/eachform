// Host menus (ADR-0041): the checks of a menu profile against the menu's declaration, and the
// one arrangement the host SDK (server) and the React SDK (Studio's in-place preview) both lay a
// menu out with. Mirrors crates/protocol/src/menu.rs (see its module docs) for the checks.

import type { MenuLink, MenuProfile, MenuRef, UiTree } from './generated/types.ts';
import { isObject } from './semantic-json.ts';

/** What a menu offers a profile (from the contract's slot `menu`). */
export interface MenuRules {
  readonly entries: readonly { readonly id: string; readonly reserved?: boolean }[];
  /** Set when the menu lists feature pages. */
  readonly pages?: string;
}

/** Whether `tree` is a menu profile (its root is a `menu` node). */
export function isMenuTree(tree: UiTree): boolean {
  return isObject(tree.root) && tree.root.type === 'menu';
}

/** The profile of a menu tree, or `null` when the tree is not one. */
export function menuProfileOf(tree: UiTree): MenuProfile | null {
  const root = tree.root;
  if (root.type !== 'menu') return null;
  return { items: root.items, ...(root.hidden === undefined ? {} : { hidden: root.hidden }) };
}

/** Every link of the profile (groups flattened), in order. */
export function menuLinks(profile: MenuProfile): MenuLink[] {
  return profile.items.flatMap((item) => ('group' in item ? item.items : [item]));
}

/** What a link or reference names, as `entry:<id>` or `page:<slug>`. */
export function menuRefKey(reference: MenuRef | MenuLink): string {
  return 'entry' in reference ? `entry:${reference.entry}` : `page:${reference.page}`;
}

/**
 * Problems of `tree` as what a feature installs into a slot: `menu` is the slot's menu
 * (`undefined` for an ordinary slot, whose tree must not be a menu profile). Empty when it passes.
 */
export function menuTreeProblems(tree: UiTree, menu: MenuRules | undefined): string[] {
  const profile = menuProfileOf(tree);
  if (menu === undefined) return profile === null ? [] : ['only a menu takes a menu profile'];
  if (profile === null) return ['a menu takes only a menu profile'];
  const problems: string[] = [];
  const names = [...menuLinks(profile), ...(profile.hidden ?? [])];
  for (const name of names) {
    if ('entry' in name) {
      const entry = menu.entries.find((candidate) => candidate.id === name.entry);
      if (entry === undefined) problems.push(`the menu has no entry \`${name.entry}\``);
      else if (entry.reserved === true) {
        problems.push(
          `entry \`${name.entry}\` is reserved: a profile cannot move, rename or hide it`,
        );
      }
    } else if (menu.pages === undefined) {
      problems.push(`the menu lists no feature pages, so page \`${name.page}\` cannot be placed`);
    }
  }
  return problems;
}

/** One link the host would show this person, before any profile. */
export interface MenuCandidate {
  /** `entry:<id>` or `page:<slug>`. */
  readonly key: string;
  readonly label: string;
  readonly href: string;
}

/** A link of an arranged menu. */
export interface ArrangedLink extends MenuCandidate {
  /** A reserved host entry (a profile cannot change it). */
  readonly reserved: boolean;
  /** Its own label when the profile shows it under another one. */
  readonly ownLabel?: string;
}

/** An item of an arranged menu. */
export type ArrangedItem =
  | { readonly kind: 'link'; readonly link: ArrangedLink }
  | { readonly kind: 'group'; readonly label: string; readonly links: readonly ArrangedLink[] };

/** What {@link arrangeMenu} lays out. */
export interface MenuArrangement {
  /** The menu's declaration (entry ids in the host's order, reserved ones marked). */
  readonly definition: Pick<MenuRules, 'entries'>;
  /** The host entries this person may see, by `entry:<id>` key (others are not shown). */
  readonly entries: ReadonlyMap<string, MenuCandidate>;
  /** The feature pages this person may see, in their usual order. */
  readonly pages: readonly MenuCandidate[];
  /** The tenant's profile, or `null` for the host's usual menu. */
  readonly profile: MenuProfile | null;
}

/**
 * Lays a menu out for one person: the leading reserved entries, the profile's items (each link
 * only if this person may see it, under the profile's label; a group only with at least one
 * link), the customizable entries and pages the profile does not name in their usual order, then
 * the trailing reserved entries. Hidden links are left out. The profile can only arrange and
 * leave out what the host would show this person, never add to it.
 */
export function arrangeMenu(arrangement: MenuArrangement): ArrangedItem[] {
  const { definition, entries, pages, profile } = arrangement;
  const reservedIds = new Set(
    definition.entries.filter((entry) => entry.reserved === true).map((entry) => entry.id),
  );
  const firstCustomizable = definition.entries.findIndex((entry) => entry.reserved !== true);
  const leading = new Set(
    definition.entries
      .slice(0, firstCustomizable === -1 ? definition.entries.length : firstCustomizable)
      .map((entry) => entry.id),
  );
  const visible = new Map<string, MenuCandidate>(entries);
  for (const page of pages) visible.set(page.key, page);
  const link = (key: string, label?: string): ArrangedLink | null => {
    const candidate = visible.get(key);
    if (candidate === undefined) return null;
    const reserved = key.startsWith('entry:') && reservedIds.has(key.slice('entry:'.length));
    if (reserved || label === undefined || label === candidate.label) {
      return { ...candidate, reserved };
    }
    return { ...candidate, label, reserved, ownLabel: candidate.label };
  };
  const host = (id: string): ArrangedItem[] => {
    const found = link(`entry:${id}`);
    return found === null ? [] : [{ kind: 'link', link: found }];
  };

  const named = new Set<string>();
  if (profile !== null) {
    for (const name of [...menuLinks(profile), ...(profile.hidden ?? [])]) {
      const key = menuRefKey(name);
      // A reserved entry keeps its place whatever a profile says.
      if (!(key.startsWith('entry:') && reservedIds.has(key.slice('entry:'.length)))) {
        named.add(key);
      }
    }
  }
  const out: ArrangedItem[] = definition.entries
    .filter((entry) => leading.has(entry.id))
    .flatMap((entry) => host(entry.id));
  for (const item of profile?.items ?? []) {
    if ('group' in item) {
      const links = item.items.flatMap((member) => {
        const key = menuRefKey(member);
        const found = named.has(key) ? link(key, member.label) : null;
        return found === null ? [] : [found];
      });
      if (links.length > 0) out.push({ kind: 'group', label: item.group, links });
    } else {
      const key = menuRefKey(item);
      const found = named.has(key) ? link(key, item.label) : null;
      if (found !== null) out.push({ kind: 'link', link: found });
    }
  }
  for (const entry of definition.entries) {
    if (entry.reserved === true || named.has(`entry:${entry.id}`)) continue;
    out.push(...host(entry.id));
  }
  for (const page of pages) {
    if (!named.has(page.key)) out.push({ kind: 'link', link: { ...page, reserved: false } });
  }
  out.push(
    ...definition.entries
      .filter((entry) => entry.reserved === true && !leading.has(entry.id))
      .flatMap((entry) => host(entry.id)),
  );
  return out;
}

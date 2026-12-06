// How FieldOps' header lays out its menu (ADR-0041): Jobs leads and Customize trails (reserved);
// between them, the organization's arrangement of our entries and its feature pages, links and
// named groups. The first few sit beside Jobs while their labels fit, the rest go under More.
// Pure, so the split is tested on its own (main-nav.tsx draws it).

import type { ArrangedItem } from '@eachform/react';

export interface NavLink {
  readonly href: string;
  readonly label: string;
}

/** An item between the reserved entries: a link, or a named group of links (a menu of its own). */
export type NavItem =
  | { readonly kind: 'link'; readonly label: string; readonly link: NavLink }
  | { readonly kind: 'group'; readonly label: string; readonly links: readonly NavLink[] };

export interface MenuLayout {
  /** Reserved entries before the rest (Jobs). */
  readonly leading: readonly NavLink[];
  readonly items: readonly NavItem[];
  /** Reserved entries after the rest (Customize). */
  readonly trailing: readonly NavLink[];
}

const plain = (link: { readonly href: string; readonly label: string }): NavLink => ({
  href: link.href,
  label: link.label,
});

const linkItems = (items: readonly ArrangedItem[]): NavLink[] =>
  items.flatMap((item) => (item.kind === 'link' ? [plain(item.link)] : []));

/** The arranged menu split around its reserved entries. */
export function menuLayout(arranged: readonly ArrangedItem[]): MenuLayout {
  const firstOpen = arranged.findIndex((item) => item.kind !== 'link' || !item.link.reserved);
  const start = firstOpen === -1 ? arranged.length : firstOpen;
  let end = arranged.length;
  while (end > start) {
    const item = arranged[end - 1];
    if (item?.kind !== 'link' || !item.link.reserved) break;
    end -= 1;
  }
  return {
    leading: linkItems(arranged.slice(0, start)),
    items: arranged
      .slice(start, end)
      .map((item): NavItem =>
        item.kind === 'link'
          ? { kind: 'link', label: item.link.label, link: plain(item.link) }
          : { kind: 'group', label: item.label, links: item.links.map(plain) },
      ),
    trailing: linkItems(arranged.slice(end)),
  };
}

/** At most this many feature pages sit beside Jobs on a wide screen. */
export const MAX_INLINE = 3;
/**
 * Their labels together are at most this many characters (with the user, organization and
 * Sign out, the header stays one row at 1024px). Feature pages name themselves, so a long label
 * goes under More rather than wrapping the header.
 */
export const INLINE_CHARACTERS = 32;

export interface NavGroups<T> {
  /** Beside Jobs on a wide screen. */
  readonly inline: readonly T[];
  /** Under More on a wide screen (on a narrow one, everything is under the menu button). */
  readonly more: readonly T[];
}

export function navGroups<T extends { readonly label: string }>(
  features: readonly T[],
): NavGroups<T> {
  let used = 0;
  let count = 0;
  for (const link of features) {
    const length = link.label.length;
    if (count === MAX_INLINE || used + length > INLINE_CHARACTERS) break;
    used += length;
    count += 1;
  }
  return { inline: features.slice(0, count), more: features.slice(count) };
}

/** Every link of `items`, groups opened. */
export function linksOf(items: readonly NavItem[]): NavLink[] {
  return items.flatMap((item) => (item.kind === 'link' ? [item.link] : item.links));
}

/** Whether `href` is the page at `pathname` (or a page under it). */
export function isCurrent(href: string, pathname: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

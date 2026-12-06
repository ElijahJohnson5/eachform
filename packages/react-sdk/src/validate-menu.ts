// Menu profile trees (ADR-0041): a `menu` node is only ever the root of a tree that reads no
// data. The browser renders nothing for one (the host draws its own menu from
// `resolveNavigation`), but accepts exactly what the protocol accepts, like every tree.

import type { MenuItem, MenuNode, MenuRef } from '@eachform/protocol';

import { PAGE_SLUG_PATTERN } from './protocol.ts';
import {
  Invalid,
  bounded,
  codePointLength,
  keys,
  messageString,
  object,
  patterned,
} from './validate-primitives.ts';
import type { PlainObject } from './validate-primitives.ts';

/** Copies of the protocol's bounds (pinned by `protocol.test.ts`). */
export const MENU_LIMITS: Readonly<{
  items: number;
  groupItems: number;
  hidden: number;
  groups: number;
  names: number;
  label: number;
}> = { items: 24, groupItems: 16, hidden: 32, groups: 6, names: 64, label: 32 };

const ENTRY_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/u;

function label(value: unknown, path: string): string {
  const text = messageString(value, path);
  const length = codePointLength(text);
  if (length < 1 || length > MENU_LIMITS.label) {
    throw new Invalid('bad_string', path, `a menu label is 1-${MENU_LIMITS.label} characters`);
  }
  return text;
}

function ref(raw: PlainObject, path: string, labelled: boolean): MenuRef & { label?: string } {
  const optional = labelled ? ['label'] : [];
  const named =
    'entry' in raw
      ? (keys(raw, path, ['entry'], optional),
        { entry: patterned(raw['entry'], `${path}/entry`, ENTRY_ID, 32) })
      : (keys(raw, path, ['page'], optional),
        { page: patterned(raw['page'], `${path}/page`, PAGE_SLUG_PATTERN, 64) });
  return raw['label'] === undefined
    ? named
    : { ...named, label: label(raw['label'], `${path}/label`) };
}

/** The root `menu` node of a tree, under the protocol's profile rules. */
export function menuNode(value: PlainObject, path: string): MenuNode {
  keys(value, path, ['type', 'items'], ['hidden']);
  const names = new Set<string>();
  const groups = new Set<string>();
  const name = (link: MenuRef, at: string): void => {
    const key = 'entry' in link ? `entry:${link.entry}` : `page:${link.page}`;
    if (names.has(key)) throw new Invalid('duplicate_id', at, 'a menu names each link once');
    names.add(key);
  };
  const items = bounded(value['items'], `${path}/items`, 'menu items', MENU_LIMITS.items).map(
    (item, i): MenuItem => {
      const at = `${path}/items/${i}`;
      const raw = object(item, at, 'menu item');
      if (!('group' in raw)) {
        const link = ref(raw, at, true);
        name(link, at);
        return link;
      }
      keys(raw, at, ['group', 'items'], []);
      const group = label(raw['group'], `${at}/group`);
      if (groups.has(group.toLowerCase())) {
        throw new Invalid('duplicate_id', `${at}/group`, 'two menu groups share a name');
      }
      groups.add(group.toLowerCase());
      const links = bounded(raw['items'], `${at}/items`, 'group items', MENU_LIMITS.groupItems).map(
        (entry, j) => {
          const link = ref(object(entry, `${at}/items/${j}`, 'link'), `${at}/items/${j}`, true);
          name(link, `${at}/items/${j}`);
          return link;
        },
      );
      const [first, ...rest] = links;
      if (first === undefined) throw new Invalid('bad_type', `${at}/items`, 'a group has a link');
      return { group, items: [first, ...rest] };
    },
  );
  let hidden: MenuRef[] | undefined;
  if (value['hidden'] !== undefined) {
    hidden = bounded(value['hidden'], `${path}/hidden`, 'hidden links', MENU_LIMITS.hidden).map(
      (entry, i) => {
        const at = `${path}/hidden/${i}`;
        const link = ref(object(entry, at, 'link'), at, false);
        name(link, at);
        return link;
      },
    );
    if (hidden.length === 0) throw new Invalid('bad_type', `${path}/hidden`, 'hides a link');
  }
  if (groups.size > MENU_LIMITS.groups) {
    throw new Invalid('too_many_items', path, `a menu has at most ${MENU_LIMITS.groups} groups`);
  }
  if (names.size > MENU_LIMITS.names || names.size === 0) {
    throw new Invalid('too_many_items', path, `a menu names 1-${MENU_LIMITS.names} links`);
  }
  const [first, ...rest] = hidden ?? [];
  return {
    type: 'menu',
    items,
    ...(first === undefined ? {} : { hidden: [first, ...rest] }),
  };
}

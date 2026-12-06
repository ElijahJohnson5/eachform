// Menu profiles (ADR-0041): the context-free shape of a UI tree with a `menu` node, and of a
// contract's menu declarations. Mirrors crates/protocol/src/semantic/menu.rs. What needs the
// contract (the menu's entries, reserved ones, its page surface) is `menuTreeProblems` in
// `menu-tree.ts`.

import { isObject } from './semantic-json.ts';
import type { JsonObject } from './semantic-json.ts';
import { childNodes } from './semantic-region.ts';

/** Most groups in one menu profile. */
export const MAX_MENU_GROUPS = 6;
/** Most entries and pages one menu profile names (items, group items and hidden together). */
export const MAX_MENU_NAMES = 64;

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

function hasMenu(node: unknown): boolean {
  if (!isObject(node)) return false;
  return node['type'] === 'menu' || childNodes(node).some((child) => hasMenu(child));
}

/** What a link or reference names: `entry:<id>` or `page:<slug>`. */
export function menuKey(value: unknown): string {
  const node = isObject(value) ? value : {};
  return typeof node['entry'] === 'string'
    ? `entry:${node['entry']}`
    : `page:${String(node['page'])}`;
}

/**
 * The rules of a profile (a `menu` node, or a plan's profile): every entry and page named at
 * most once across items, groups and `hidden`, unique group labels ignoring case, at most
 * {@link MAX_MENU_GROUPS} groups and {@link MAX_MENU_NAMES} names, and at least one name.
 */
export function checkMenuProfile(profile: JsonObject): void {
  const names = new Set<string>();
  const groups = new Set<string>();
  let count = 0;
  const name = (value: unknown): void => {
    const key = menuKey(value);
    count += 1;
    if (names.has(key)) {
      const [kind, id] = key.split(/:(.*)/su);
      throw new Error(`${kind ?? ''} \`${id ?? ''}\` is named twice in the menu`);
    }
    names.add(key);
  };
  for (const item of list(profile['items'])) {
    if (isObject(item) && typeof item['group'] === 'string') {
      const group = item['group'];
      if (groups.has(group.toLowerCase()))
        throw new Error(`group \`${group}\` is in the menu twice`);
      groups.add(group.toLowerCase());
      for (const link of list(item['items'])) name(link);
    } else {
      name(item);
    }
  }
  for (const hidden of list(profile['hidden'])) name(hidden);
  if (groups.size > MAX_MENU_GROUPS)
    throw new Error(`more than ${MAX_MENU_GROUPS} groups in the menu`);
  if (count > MAX_MENU_NAMES) throw new Error(`the menu names more than ${MAX_MENU_NAMES} links`);
  if (count === 0) throw new Error('the menu names no link');
}

/**
 * The shape of a menu tree: a `menu` node only as the root, with no `data`; then the profile
 * rules. A tree without a `menu` node passes.
 */
export function checkMenuTreeShape(tree: unknown): void {
  const root = isObject(tree) ? tree['root'] : undefined;
  if (!isObject(root) || root['type'] !== 'menu') {
    if (hasMenu(root)) throw new Error('a menu node is only the root of a menu tree');
    return;
  }
  const data = isObject(tree) ? tree['data'] : undefined;
  if (isObject(data) && Object.keys(data).length > 0) throw new Error('a menu tree reads no data');
  checkMenuProfile(root);
}

/**
 * A contract's menu declarations: unique entry ids, reserved entries only before or after every
 * customizable one, `pages` a declared page surface, and never a region too.
 */
export function checkContractMenus(slots: JsonObject, pageSurfaces: JsonObject): void {
  for (const [name, slot] of Object.entries(slots)) {
    if (!isObject(slot) || !isObject(slot['menu'])) continue;
    const menu = slot['menu'];
    if (Object.hasOwn(slot, 'region')) throw new Error(`slots.${name} is both a region and a menu`);
    const ids = new Set<string>();
    // 0: leading reserved entries, 1: customizable ones, 2: trailing reserved entries.
    let phase = 0;
    for (const entry of list(menu['entries'])) {
      const definition = isObject(entry) ? entry : {};
      const id = String(definition['id']);
      if (ids.has(id)) throw new Error(`slots.${name}.menu declares entry \`${id}\` twice`);
      ids.add(id);
      const reserved = definition['reserved'] === true;
      if (reserved) {
        if (phase === 1) phase = 2;
      } else if (phase === 2) {
        throw new Error(
          `slots.${name}.menu: entry \`${id}\` sits between reserved entries; reserved entries only lead or trail the menu`,
        );
      } else {
        phase = 1;
      }
    }
    const pages = menu['pages'];
    if (typeof pages === 'string' && !Object.hasOwn(pageSurfaces, pages)) {
      throw new Error(`slots.${name}.menu.pages names \`${pages}\`, which is not a page surface`);
    }
  }
}

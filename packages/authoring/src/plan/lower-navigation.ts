/**
 * Lowering a plan's `navigation` (ADR-0041): each arranged menu becomes one UI tree,
 * `navigation/<menu-in-kebab-case>.json`, under the manifest's `ui[<menu>]`, so the runtime
 * serves it as the menu's one panel. The tree reads no data; its root is a `menu` node with the
 * profile's items and hidden links exactly as the plan has them (canonical JSON orders keys, so
 * equal profiles lower to equal bytes). The manifest requires the menu's slot. Plans without
 * `navigation` lower exactly as before.
 */

import { validateValue } from '@eachform/protocol';
import type { MenuProfile, UiTree } from '@eachform/protocol';

/** The bundle path of menu `name`'s tree: its name in kebab case (`app.navigation`). */
export function navigationPath(name: string): string {
  const kebab = name.replaceAll('.', '-').replaceAll(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
  return `navigation/${kebab}.json`;
}

/** The UI tree of one arranged menu (checked plan). */
export function navigationTree(profile: MenuProfile): UiTree {
  const tree = {
    protocol: 1,
    data: {},
    root: {
      type: 'menu',
      items: profile.items,
      ...(profile.hidden === undefined ? {} : { hidden: profile.hidden }),
    },
  };
  validateValue('ui-tree', tree);
  return tree;
}

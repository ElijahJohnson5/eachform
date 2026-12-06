// A host menu as the Capability Catalog describes it (ADR-0041).

import type { CapabilityCatalog } from '@eachform/protocol';

import type { RegisteredMenu } from './registry.ts';

export type CatalogMenu = NonNullable<CapabilityCatalog['capabilities'][string]>['menu'];

/** A menu as the catalog describes it: entries with labels, reserved flags and roles. */
export function catalogMenu(menu: RegisteredMenu): CatalogMenu {
  const entries = menu.entries.map((entry) => {
    const [role, ...roles] = entry.roles ?? [];
    return {
      id: entry.id,
      label: entry.label,
      reserved: entry.reserved,
      ...(role === undefined ? {} : { roles: [role, ...roles] as [string, ...string[]] }),
    };
  });
  const [first, ...rest] = entries;
  if (first === undefined) throw new Error('a menu has at least one entry');
  return {
    entries: [first, ...rest],
    ...(menu.pages === undefined ? {} : { pages: menu.pages.surface }),
  };
}

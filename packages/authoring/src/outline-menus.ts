/**
 * The menus part of a draft's outline (ADR-0041), for Studio's menu editor: every host menu the
 * catalog offers to plans, with its label, its entries in the host's order (labels, whether the
 * organization may change them), whether it lists the organization's pages, and the draft's
 * arrangement of it (`null`: the usual menu). Pure.
 */

import type { CapabilityCatalog, FeaturePlan, MenuProfile } from '@eachform/protocol';

export interface OutlineMenu {
  readonly name: string;
  readonly label: string;
  readonly entries: readonly {
    readonly id: string;
    readonly label: string;
    readonly reserved: boolean;
  }[];
  /** Whether the menu lists the organization's feature pages. */
  readonly pages: boolean;
  readonly profile: MenuProfile | null;
}

/** Every menu the catalog offers to plans, as the editor needs it, in name order. */
export function menusOutline(plan: FeaturePlan, catalog: CapabilityCatalog): OutlineMenu[] {
  return Object.values(catalog.capabilities)
    .flatMap((capability) => {
      if (capability?.kind !== 'slot' || !capability.authorable || !capability.menu) return [];
      return [
        {
          name: capability.name,
          label: capability.label ?? capability.name,
          entries: capability.menu.entries.map((entry) => ({
            id: entry.id,
            label: entry.label,
            reserved: entry.reserved,
          })),
          pages: capability.menu.pages !== undefined,
          profile: plan.navigation?.[capability.name] ?? null,
        },
      ];
    })
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

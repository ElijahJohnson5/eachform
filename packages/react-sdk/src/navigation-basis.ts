/**
 * What a host menu shows the admin on this page (ADR-0041), for Studio in the same tab: the
 * links the host would show them before any arrangement (`preview` of `resolveNavigation`, given
 * to admins only) and the organization's installed arrangement. `useNavigationMenu` publishes it
 * while the menu is on screen; Studio's menu editor reads labels of the organization's pages from
 * it and offers "Customize the menu" while one is there. Browser-only and per tab; it carries
 * nothing the admin's page did not already render.
 */

import type { MenuProfile } from '@eachform/protocol';
import type { MenuCandidate } from '@eachform/protocol/menu';
import { useSyncExternalStore } from 'react';

/** One host menu as the admin's page has it. */
export interface MenuBasis {
  readonly menu: string;
  readonly definition: {
    readonly entries: readonly { readonly id: string; readonly reserved: boolean }[];
  };
  /** The host entries the admin may see. */
  readonly entries: readonly MenuCandidate[];
  /** The organization's feature pages the admin may open, in their usual order. */
  readonly pages: readonly MenuCandidate[];
  /** The installed arrangement (`null`: the usual menu). */
  readonly profile: MenuProfile | null;
}

let bases: ReadonlyMap<string, MenuBasis> = new Map();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(next: ReadonlyMap<string, MenuBasis>): void {
  bases = next;
  for (const listener of listeners) listener();
}

const snapshot = (): ReadonlyMap<string, MenuBasis> => bases;
const EMPTY: ReadonlyMap<string, MenuBasis> = new Map();

/** The menus on this page that the admin may arrange. */
export const menuBases = {
  /** Publishes `basis` while its menu is on screen; the returned function takes it back. */
  publish(basis: MenuBasis): () => void {
    const next = new Map(bases);
    next.set(basis.menu, basis);
    emit(next);
    return () => {
      if (bases.get(basis.menu) !== basis) return;
      const after = new Map(bases);
      after.delete(basis.menu);
      emit(after);
    };
  },
  get: (menu: string): MenuBasis | null => bases.get(menu) ?? null,
};

/** Every menu on this page with what it shows the admin, by menu name. */
export function useMenuBases(): ReadonlyMap<string, MenuBasis> {
  return useSyncExternalStore(subscribe, snapshot, () => EMPTY);
}

/** What menu `name` shows the admin on this page, or `null` when it is not on screen. */
export function useMenuBasis(name: string): MenuBasis | null {
  return useMenuBases().get(name) ?? null;
}

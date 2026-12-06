/**
 * Preview in place (E4): while Studio's drawer is open on a page that a draft changes, the
 * draft **overrides** that page in this browser tab only. `EachformPage` then renders the
 * draft's tree (through `client`, a preview client: live reads, writes to an overlay, actions
 * as dry runs) under a "Previewing draft" ribbon instead of the installed page. The override is
 * module state in the browser: it is never sent to the server, other tabs and other people never
 * see it, and Studio clears it when the drawer closes. Server renders always see none.
 *
 * Regions (ADR-0031) preview the same way: `EachformRegion` renders the draft's layout of a region
 * the override names, in place on the host page, with its live (or sample) data.
 *
 * Menus (ADR-0041) too: `useNavigationMenu` lays the host's menu out with the draft's profile of
 * it (the links the host shows this admin, never more), in place in the host's own navigation.
 */

import type { MenuProfile } from '@eachform/protocol';
import { useSyncExternalStore } from 'react';

import type { EachformBrowserClient } from './client-types.ts';
import type { PlacedPage } from './page-place.ts';
import type { JsonObject, UiTree, ValidPanel } from './protocol.ts';

/** A draft's layout of one region (ADR-0031), as Studio previews it in place. */
export interface RegionDraft {
  /**
   * The layout to show: a region layout tree (the saved draft's, or the one the admin is
   * arranging, unsaved), or `null` for the region's default (the draft drops its layout).
   */
  readonly tree: UiTree | null;
  /**
   * The data of the draft's layout for a region context: a panel whose `data` covers every data
   * key `tree` uses (feature content only moves between cells, it is never new), or `null` when
   * the draft has nothing to read for it. Not called for a layout without data.
   */
  readonly read: (context: JsonObject, signal: AbortSignal) => Promise<ValidPanel | null>;
}

/** A draft's profile of one host menu (ADR-0041), as Studio previews it in place. */
export interface MenuDraft {
  /** The arrangement on screen (saved or not), or `null` for the menu's usual order. */
  readonly profile: MenuProfile | null;
}

export interface DraftOverride {
  /** Who set it (Studio's conversation id); `clear` with another id leaves it. */
  readonly id: string;
  /** The feature the draft changes. */
  readonly feature: string;
  /** Page slugs the draft has: these pages render the draft. */
  readonly slugs: readonly string[];
  /**
   * The draft's pages with their parents (ADR-0039), so a draft page links to its pages by their
   * paths and shows its breadcrumbs. Without it, draft pages are all top pages.
   */
  readonly pages?: readonly PlacedPage[];
  /**
   * Panels the draft puts in host slots, slot name to the panel's slug (read through `client`
   * like a page, with the slot context as its page context): these slots show the draft's panel
   * in place of the feature's installed one.
   */
  readonly slots?: Readonly<Record<string, string>>;
  /** Which draft, e.g. "Draft 3" or "Not saved yet". */
  readonly label: string;
  /** What the data is, e.g. "Real data · nothing you do here is saved". */
  readonly note: string;
  /** Answers `fetchPage` for the draft's pages and takes their form submits (never the host's). */
  readonly client: EachformBrowserClient;
  /** The regions the draft lays out, by region name (ADR-0031). */
  readonly regions?: Readonly<Record<string, RegionDraft>>;
  /** The menus the draft arranges, by menu name (ADR-0041). */
  readonly menus?: Readonly<Record<string, MenuDraft>>;
}

let current: DraftOverride | null = null;
/** How many draft pages this tab shows now (so Studio can offer to look at them). */
let shown = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function emit(next: DraftOverride | null): void {
  current = next;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** This tab's draft override (Studio sets and clears it). */
export const draftOverride: {
  readonly get: () => DraftOverride | null;
  readonly set: (override: DraftOverride) => void;
  readonly clear: (id?: string) => void;
  /** Called by a draft page while it is on screen; returns its release. */
  readonly show: () => () => void;
} = {
  get: () => current,
  show: () => {
    shown += 1;
    notify();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      shown -= 1;
      notify();
    };
  },
  set: (override) => emit(override),
  // Only the owner's: a closing drawer does not clear an override another Studio set since.
  clear: (id) => {
    if (current !== null && (id === undefined || current.id === id)) emit(null);
  },
};

/** The override for `slug`, if the tab has one that covers it. */
export function useDraftOverride(slug: string | undefined): DraftOverride | null {
  const override = useSyncExternalStore(subscribe, draftOverride.get, () => null);
  return override !== null && slug !== undefined && override.slugs.includes(slug) ? override : null;
}

/** The override's draft of region `name`, if the tab has one that covers it. */
export function useDraftRegion(
  name: string,
): { readonly override: DraftOverride; readonly region: RegionDraft } | null {
  const override = useSyncExternalStore(subscribe, draftOverride.get, () => null);
  const region =
    override?.regions && Object.hasOwn(override.regions, name) ? override.regions[name] : undefined;
  return override !== null && region !== undefined ? { override, region } : null;
}

/** The override's draft of menu `name`, if the tab has one that covers it. */
export function useDraftMenu(
  name: string,
): { readonly override: DraftOverride; readonly menu: MenuDraft } | null {
  const override = useSyncExternalStore(subscribe, draftOverride.get, () => null);
  const menu =
    override?.menus && Object.hasOwn(override.menus, name) ? override.menus[name] : undefined;
  return override !== null && menu !== undefined ? { override, menu } : null;
}

/** The override's panel for slot `name` (its slug), if the tab has one that covers it. */
export function useDraftSlot(
  name: string,
): { readonly override: DraftOverride; readonly slug: string } | null {
  const override = useSyncExternalStore(subscribe, draftOverride.get, () => null);
  const slug =
    override?.slots && Object.hasOwn(override.slots, name) ? override.slots[name] : undefined;
  return override !== null && slug !== undefined ? { override, slug } : null;
}

/** Whether this tab shows a draft page in place now (Studio offers to look at it). */
export function useDraftShown(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => shown > 0,
    () => false,
  );
}

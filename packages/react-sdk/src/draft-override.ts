/**
 * Preview in place (E4): while Studio's drawer is open on a page that a draft changes, the
 * draft **overrides** that page in this browser tab only. `EachformPage` then renders the
 * draft's tree (through `client`, a preview client: live reads, writes to an overlay, actions
 * as dry runs) under a "Previewing draft" ribbon instead of the installed page. The override is
 * module state in the browser: it is never sent to the server, other tabs and other people never
 * see it, and Studio clears it when the drawer closes. Server renders always see none.
 */

import { useSyncExternalStore } from 'react';

import type { EachformBrowserClient } from './client-types.ts';

export interface DraftOverride {
  /** Who set it (Studio's conversation id); `clear` with another id leaves it. */
  readonly id: string;
  /** The feature the draft changes. */
  readonly feature: string;
  /** Page slugs the draft has: these pages render the draft. */
  readonly slugs: readonly string[];
  /** Which draft, e.g. "Draft 3" or "Not saved yet". */
  readonly label: string;
  /** What the data is, e.g. "Real data · nothing you do here is saved". */
  readonly note: string;
  /** Answers `fetchPage` for the draft's pages and takes their form submits (never the host's). */
  readonly client: EachformBrowserClient;
}

let current: DraftOverride | null = null;
const listeners = new Set<() => void>();

function emit(next: DraftOverride | null): void {
  current = next;
  for (const listener of listeners) listener();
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
} = {
  get: () => current,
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

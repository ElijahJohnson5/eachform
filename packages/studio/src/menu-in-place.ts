// Preview in place for a menu (ADR-0041): while the menu editor is open in the drawer, the
// host's own menu on the page behind Studio shows the arrangement on screen (saved or not), only
// to this admin and in this tab, over the links the host already shows them. Leaving the editor,
// or the drawer closing, gives the menu back as it is.

import { draftOverride } from '@eachform/react';
import type { MenuProfile } from '@eachform/react';
import { useEffect } from 'react';

import { LIVE_NOTE, SAMPLE_NOTE } from './draft-client.ts';
import type { PreviewMode } from './types.ts';

export interface MenuInPlace {
  readonly conversation: string;
  readonly feature: string;
  readonly menu: string;
  /** The arrangement on screen (`null`: the usual menu). */
  readonly profile: MenuProfile | null;
  readonly mode: PreviewMode;
  /** "Draft 3", "Not saved yet". */
  readonly label: string;
}

/** Sets this tab's draft override for the menu while `draft` is given; clears it after. */
export function useMenuInPlace(draft: MenuInPlace | null): void {
  const profileKey = draft === null ? null : JSON.stringify(draft.profile);
  const key = draft === null ? null : `${draft.conversation}:${draft.label}:${draft.mode}`;
  useEffect(() => {
    if (draft === null) return;
    const { conversation, feature, menu, profile, mode, label } = draft;
    draftOverride.set({
      id: conversation,
      feature,
      slugs: [],
      label,
      note: mode === 'live-read-only' ? LIVE_NOTE : SAMPLE_NOTE,
      // No pages: the override only answers for the menu.
      client: { fetchSlot: () => Promise.resolve({ panels: [] }) },
      menus: { [menu]: { profile } },
    });
    // `profileKey` is the arrangement; `key` the draft and data mode.
  }, [profileKey, key]);
  // Cleared once, when the editor goes away.
  const conversation = draft?.conversation ?? null;
  useEffect(() => {
    if (conversation === null) return undefined;
    return () => draftOverride.clear(conversation);
  }, [conversation]);
}

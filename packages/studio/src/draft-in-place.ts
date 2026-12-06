// Preview in place (E4): while the Studio drawer is open on a draft, the host's own pages that
// the draft has show the draft instead, in this tab only (`draftOverride` of `@eachform/react`),
// with the same data rules as the preview: live and read only, or sample data. Closing the
// drawer, leaving the draft or another draft taking over removes it. Never on the server.
// A panel the draft puts in a host slot ("Add something here") shows in that slot the same way.

import { draftOverride } from '@eachform/react';
import type { PreviewPageSpec } from '@eachform/react/preview';
import { useEffect } from 'react';

import { LIVE_NOTE, SAMPLE_NOTE, draftClient } from './draft-client.ts';
import type { DraftSource } from './draft-client.ts';
import { placedPages } from './draft-places.tsx';
import type { StudioClient } from './request.ts';
import type { PreviewFixtureData, PreviewMode } from './types.ts';

export interface DraftInPlace {
  readonly conversation: string;
  readonly feature: string;
  /** The draft's pages, and its panels with the slot each goes in. */
  readonly pages: readonly (PreviewPageSpec & { readonly slot?: string | null })[];
  readonly fixtures: PreviewFixtureData | null;
  readonly mode: PreviewMode;
  readonly source: DraftSource;
  readonly client: StudioClient;
  /** "Draft 3", "Not saved yet". */
  readonly label: string;
  /** A new value (a new draft version or provisional state) sets a fresh override. */
  readonly revision: string;
}

/** Sets this tab's draft override while `draft` is given; clears it after. */
export function useDraftInPlace(draft: DraftInPlace | null): void {
  const key = draft === null ? null : `${draft.conversation}:${draft.revision}:${draft.mode}`;
  useEffect(() => {
    if (draft === null) return undefined;
    const client = draftClient({
      mode: draft.mode,
      client: draft.client,
      conversation: draft.conversation,
      source: draft.source,
      feature: draft.feature,
      pages: draft.pages,
      fixtures: draft.fixtures,
    });
    if (client === null) return undefined;
    draftOverride.set({
      id: draft.conversation,
      feature: draft.feature,
      slugs: draft.pages.filter((page) => !page.slot).map((page) => page.slug),
      slots: Object.fromEntries(
        draft.pages.flatMap((page) => (page.slot ? [[page.slot, page.slug] as const] : [])),
      ),
      label: draft.label,
      note: draft.mode === 'live-read-only' ? LIVE_NOTE : SAMPLE_NOTE,
      client,
      pages: placedPages(draft.pages),
    });
    return () => draftOverride.clear(draft.conversation);
    // `key` names the draft, its revision and the data mode.
  }, [key]);
}

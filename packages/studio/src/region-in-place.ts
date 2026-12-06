// Preview in place for a region (ADR-0031, E4): while the region editor is open in the drawer,
// the host page's region shows the arrangement on screen (saved or not) under the "Previewing
// draft" ribbon, in this tab only. Feature content reads the saved draft's data live and read
// only through the relay, or shows empty on sample data. Leaving the editor, or the drawer
// closing, takes it away.

import { draftOverride, validatePanel } from '@eachform/react';
import type { JsonObject, RegionDraft, UiTree, ValidPanel } from '@eachform/react';
import { useEffect, useRef } from 'react';

import { LIVE_NOTE, SAMPLE_NOTE } from './draft-client.ts';
import type { DraftSource } from './draft-client.ts';
import { errorOf, isRecord, relayFetch } from './request.ts';
import type { StudioClient } from './request.ts';
import type { PreviewMode } from './types.ts';

/** The saved draft's layout of `region` with live data, from the relay; `null`: none. */
export async function readLiveRegion(
  client: StudioClient,
  conversation: string,
  source: DraftSource,
  region: string,
  context: JsonObject,
  signal: AbortSignal,
): Promise<ValidPanel | null> {
  const response = await relayFetch(
    client,
    `authoring/conversations/${encodeURIComponent(conversation)}/preview`,
    'POST',
    {
      signal,
      body: {
        source: source.kind,
        ...(source.kind === 'working' ? { turnId: source.turnId } : {}),
        region,
        pageContext: context,
      },
    },
  );
  const body: unknown = await response.json().catch(() => undefined);
  if (response.status === 404) return null;
  if (!response.ok) throw errorOf(response.status, body);
  const found = isRecord(body) && isRecord(body['region']) ? body['region'] : undefined;
  const result = found ? validatePanel(found['panel']) : undefined;
  if (!result?.ok) throw errorOf(503, { code: 'studio_unavailable' });
  return result.value;
}

/** Empty data for every key of `tree` (a preview on sample data shows the layout, no records). */
function emptyPanel(feature: string, panelId: string, tree: UiTree): ValidPanel {
  const data: Record<string, JsonObject | null> = {};
  for (const [key, source] of Object.entries(tree.data)) {
    if (source === undefined) continue;
    data[key] =
      'query' in source
        ? source.query.aggregate === undefined
          ? { items: [], truncated: false }
          : { measures: {}, truncated: false }
        : 'record' in source
          ? null
          : {};
  }
  return { feature, panelId, diagnosticId: '0'.repeat(32), tree, data };
}

export interface RegionInPlace {
  readonly conversation: string;
  readonly feature: string;
  readonly region: string;
  /** The arrangement on screen, as a layout tree. */
  readonly tree: UiTree;
  /** What `tree`'s data reads: changes reload it; rearranging alone does not. */
  readonly dataKey: string;
  readonly mode: PreviewMode;
  readonly source: DraftSource | null;
  readonly client: StudioClient;
  /** "Draft 3", "Not saved yet". */
  readonly label: string;
}

/** Sets this tab's draft override for the region while `draft` is given; clears it after. */
export function useRegionInPlace(draft: RegionInPlace | null): void {
  const latest = useRef(draft);
  latest.current = draft;
  const treeKey = draft === null ? null : JSON.stringify(draft.tree);
  const key = draft === null ? null : `${draft.conversation}:${draft.label}:${draft.mode}`;
  useEffect(() => {
    if (draft === null) return undefined;
    const { conversation, feature, region, tree, mode, source, client } = draft;
    const read: RegionDraft['read'] = async (context, signal) => {
      const now = latest.current;
      if (mode === 'live-read-only' && source !== null && now !== null) {
        return readLiveRegion(client, conversation, source, region, context, signal);
      }
      return emptyPanel(feature, region, now?.tree ?? tree);
    };
    draftOverride.set({
      id: conversation,
      feature,
      slugs: [],
      label: draft.label,
      note: mode === 'live-read-only' ? LIVE_NOTE : SAMPLE_NOTE,
      // No pages: the override only answers for the region.
      client: { fetchSlot: () => Promise.resolve({ panels: [] }) },
      regions: { [region]: { tree, read } },
    });
    return undefined;
    // `treeKey` is the arrangement; `key` the draft and data mode.
  }, [treeKey, key, draft?.dataKey]);
  // Cleared once, when the editor goes away.
  const conversation = draft?.conversation ?? null;
  useEffect(() => {
    if (conversation === null) return undefined;
    return () => draftOverride.clear(conversation);
  }, [conversation]);
}

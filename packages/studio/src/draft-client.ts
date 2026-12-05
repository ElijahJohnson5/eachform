// The preview clients Studio renders a draft's pages with (E4): on live data, read only, through
// the relay's `preview` operation; or on the sample data that came with the draft. Either way a
// form's writes stay in this browser (an overlay or a copy of the samples) and actions are dry
// runs: nothing a preview does reaches the host or the organization's records.

import { validatePanel } from '@eachform/react';
import type { EachformBrowserClient, JsonObject, PageRequest, ValidPanel } from '@eachform/react';
import {
  PreviewRecordStore,
  createLivePreviewPageClient,
  createPreviewPageClient,
} from '@eachform/react/preview';
import type { PreviewAction, PreviewPageSpec, PreviewWrite } from '@eachform/react/preview';

import { errorOf, isRecord, relayFetch } from './request.ts';
import type { StudioClient } from './request.ts';
import type { PreviewFixtureData, PreviewMode } from './types.ts';

/** Which draft to read live: the saved one, or what a running turn of this admin is changing. */
export type DraftSource =
  | { readonly kind: 'draft' }
  | { readonly kind: 'working'; readonly turnId: string };

/** The banner over a live preview, and the note of the in-place ribbon. */
export const LIVE_NOTE = 'Real data · nothing you do here is saved';
export const SAMPLE_NOTE = 'Sample data · nothing you do here is saved';

/** Route context values the relay accepts: scalars only. */
function scalars(context: JsonObject): JsonObject {
  return Object.fromEntries(
    Object.entries(context).filter(
      ([, value]) =>
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value)),
    ),
  );
}

/**
 * One page of the draft with live data, from the relay: the panel, `null` when the page does not
 * render for this admin (or this context), or a `StudioRequestError` (a refusal says why in
 * product language, e.g. the policy keeps sample data).
 */
export async function readLivePage(
  client: StudioClient,
  conversation: string,
  source: DraftSource,
  request: Pick<PageRequest, 'slug' | 'pageContext'>,
  signal?: AbortSignal,
): Promise<ValidPanel | null> {
  const response = await relayFetch(
    client,
    `authoring/conversations/${encodeURIComponent(conversation)}/preview`,
    'POST',
    {
      ...(signal ? { signal } : {}),
      body: {
        source: source.kind,
        ...(source.kind === 'working' ? { turnId: source.turnId } : {}),
        slug: request.slug,
        pageContext: scalars(request.pageContext),
      },
    },
  );
  const body: unknown = await response.json().catch(() => undefined);
  if (response.status === 404) return null;
  if (!response.ok) throw errorOf(response.status, body);
  const page = isRecord(body) && isRecord(body['page']) ? body['page'] : undefined;
  const result = page ? validatePanel(page['panel']) : undefined;
  if (!result?.ok) throw errorOf(503, { code: 'studio_unavailable' });
  return result.value;
}

export interface DraftClientOptions {
  readonly mode: PreviewMode;
  readonly client: StudioClient;
  readonly conversation: string;
  readonly source: DraftSource;
  readonly feature: string;
  readonly pages: readonly PreviewPageSpec[];
  /** The draft's sample data (synthetic mode, and the sample roles of a live preview). */
  readonly fixtures: PreviewFixtureData | null;
  readonly onWrite?: (write: PreviewWrite) => void;
  readonly onAction?: (action: PreviewAction) => void;
}

/** The browser client a draft page renders with (see the module); `null`: nothing to read. */
export function draftClient(options: DraftClientOptions): EachformBrowserClient | null {
  const report = {
    ...(options.onWrite ? { onWrite: options.onWrite } : {}),
    ...(options.onAction ? { onAction: options.onAction } : {}),
  };
  if (options.mode === 'live-read-only') {
    return createLivePreviewPageClient({
      read: (request, { signal }) =>
        readLivePage(options.client, options.conversation, options.source, request, signal),
      ...report,
    });
  }
  if (!options.fixtures) return null;
  return createPreviewPageClient({
    feature: options.feature,
    pages: options.pages,
    store: new PreviewRecordStore(options.fixtures.records),
    resources: options.fixtures.resources,
    ...(options.fixtures.choices === undefined ? {} : { choices: options.fixtures.choices }),
    ...report,
  });
}

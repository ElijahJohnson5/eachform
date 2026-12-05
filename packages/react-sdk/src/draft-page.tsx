'use client';

// A page drawn from a draft (preview in place, E4): the draft's tree and data come from the
// override's preview client, never from the host's page routes, and the page sits under a
// "Previewing draft" ribbon so nobody mistakes it for what the team sees.

import { useEffect, useEffectEvent, useId, useState } from 'react';
import type { ReactNode } from 'react';

import type { EachformBrowserClient } from './client-types.ts';
import { draftOverride } from './draft-override.ts';
import type { DraftOverride } from './draft-override.ts';
import type { JsonObject, ValidPanel } from './protocol.ts';
import type { EachformErrorEvent } from './provider.tsx';

/** What the draft page shows while it loads, and when it does not render. */
type Loaded =
  | { readonly state: 'loading' }
  | { readonly state: 'ready'; readonly panel: ValidPanel }
  | { readonly state: 'none' }
  | { readonly state: 'failed' };

interface Answer {
  readonly client: EachformBrowserClient;
  readonly key: string;
  readonly loaded: Loaded;
}

export interface DraftPageProps {
  readonly override: DraftOverride;
  readonly slug: string;
  /** Default `custom.page`. */
  readonly surface?: string;
  readonly pageContext: JsonObject;
  readonly onError?: (event: EachformErrorEvent) => void;
  /** Renders a loaded panel (the page renderer, given by `EachformPage` to avoid a cycle). */
  readonly render: (panel: ValidPanel) => ReactNode;
}

/** The ribbon over a draft page: says it is a draft, which one, and what the data is. */
export function DraftRibbon({
  id,
  label,
  note,
}: {
  readonly id: string;
  readonly label: string;
  readonly note: string;
}): ReactNode {
  return (
    <div className="eachform-draft__ribbon" id={id}>
      <strong className="eachform-draft__title">Previewing draft</strong>
      <span className="eachform-draft__label">{label}</span>
      <span className="eachform-draft__note">{note}</span>
    </div>
  );
}

/**
 * Loads the draft page through the override's client and renders it under the ribbon. Any
 * failure shows a short message in the frame; it never falls back to the installed page, which
 * would pass the installed version off as the draft.
 */
export function DraftPage({
  override,
  slug,
  surface = 'custom.page',
  pageContext,
  onError,
  render,
}: DraftPageProps): ReactNode {
  const ribbonId = useId();
  // What was loaded, for which request: a new request shows "loading" until it answers.
  const [answer, setAnswer] = useState<Answer | null>(null);
  const report = useEffectEvent((event: EachformErrorEvent) => {
    if (onError) onError(event);
    else console.warn(`[eachform] ${event.kind} (${event.slot}): ${event.message}`);
  });
  const read = useEffectEvent((signal: AbortSignal) =>
    override.client.fetchPage?.({ surface, slug, pageContext }, { signal }),
  );
  // `pageContext` is a new object on every render: the request is keyed by its JSON.
  const key = JSON.stringify([surface, slug, pageContext]);
  const client = override.client;
  useEffect(() => {
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      let loaded: Loaded;
      try {
        const panel = await read(controller.signal);
        loaded =
          panel === null || panel === undefined ? { state: 'none' } : { state: 'ready', panel };
      } catch (error) {
        if (controller.signal.aborted) return;
        loaded = { state: 'failed' };
        report({
          kind: 'request_failed',
          slot: `page:${slug}`,
          message: 'the draft page could not be loaded',
          error,
        });
      }
      if (!controller.signal.aborted) setAnswer({ client, key, loaded });
    };
    void load();
    return () => controller.abort();
  }, [client, key, slug]);
  // Studio offers "See it on this page" while a draft page is on screen.
  useEffect(() => draftOverride.show(), []);
  const loaded: Loaded =
    answer !== null && answer.client === client && answer.key === key
      ? answer.loaded
      : { state: 'loading' };

  return (
    <section
      className="eachform-draft"
      aria-labelledby={ribbonId}
      aria-busy={loaded.state === 'loading'}
      data-eachform-draft={override.id}
    >
      <DraftRibbon id={ribbonId} label={override.label} note={override.note} />
      <div className="eachform-draft__page">
        {loaded.state === 'ready' ? (
          render(loaded.panel)
        ) : loaded.state === 'loading' ? (
          <div className="eachform-loading" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
        ) : (
          <p className="eachform-panel-fallback">
            {loaded.state === 'none'
              ? 'The draft doesn’t show this page here.'
              : 'The draft page could not be loaded. Try again from Studio.'}
          </p>
        )}
      </div>
    </section>
  );
}

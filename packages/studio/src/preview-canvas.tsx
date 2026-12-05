'use client';

// The interactive preview: choose who to see it as and which page, and use the page. With live
// previews on (E4), "You" shows the organization's real data, read only, through the relay; a
// sample role shows the draft's sample data (simulated people, never an impersonation). Either
// way it renders through the production page renderer and the host's own components, so it
// looks the way the published change will, and nothing a form does is saved or run: writes stay
// in this browser and actions are dry runs, listed under the page.

import { EachformPage } from '@eachform/react';
import type {
  EachformBrowserClient,
  HostComponents,
  JsonObject,
  LinkProps,
  ValidPanel,
} from '@eachform/react';
import {
  describePreviewAction,
  describePreviewWrite,
  previewAudience,
} from '@eachform/react/preview';
import type { PreviewPageSpec, PreviewSample } from '@eachform/react/preview';
import { createContext, use, useEffect, useId, useMemo, useState } from 'react';
import type { ComponentType, ReactNode } from 'react';

import { useStudioConfig } from './config.tsx';
import { LIVE_NOTE, draftClient } from './draft-client.ts';
import type { DraftSource } from './draft-client.ts';
import { problemText } from './request.ts';
import type { StudioClient } from './request.ts';
import type { PreviewFixtureData } from './types.ts';

interface Location {
  readonly slug: string;
  readonly context: JsonObject;
}

const Navigate = createContext<(to: Location) => void>(() => {});

const HostLink = createContext<ComponentType<LinkProps> | null>(null);

/**
 * Feature links move between the previewed pages; nothing navigates away from Studio. The
 * host's own link is drawn (so the page looks like the host's), its click taken here.
 */
function PreviewLink(props: LinkProps): ReactNode {
  const go = use(Navigate);
  const Host = use(HostLink);
  const navigate = () => go({ slug: props.slug, context: { ...props.context } });
  if (Host === null) {
    return (
      <button
        type="button"
        className="eachform-link eachform-link--action"
        dir="auto"
        onClick={navigate}
      >
        {props.children}
      </button>
    );
  }
  return (
    <span
      className="ef-preview-link"
      onClickCapture={(event) => {
        // Before the host's link sees it: no navigation, the preview moves instead.
        event.preventDefault();
        event.stopPropagation();
        navigate();
      }}
    >
      <Host {...props} />
    </span>
  );
}

/** The live preview's "who": the admin, on the organization's real data. */
const YOU = 'you';

/** What the canvas needs to read the draft live (absent: sample data only). */
export interface LivePreview {
  readonly client: StudioClient;
  readonly conversation: string;
  readonly source: DraftSource;
  /** Where Studio was opened (e.g. `{ jobId }` on a job page): the pages' route context. */
  readonly context: JsonObject;
}

export interface PreviewCanvasProps {
  readonly feature: string;
  readonly pages: readonly PreviewPageSpec[];
  readonly fixtures: PreviewFixtureData | null;
  readonly initialSlug?: string | undefined;
  /** Shows a draft (a tracing-paper frame) rather than what is live. */
  readonly draft: boolean;
  /** Shows what Studio is changing right now, not saved yet (E3-b). */
  readonly provisional?: boolean;
  /** Which version the frame shows, e.g. "Draft 2" ("…, sample data" is added). */
  readonly caption: string;
  readonly live?: LivePreview | null;
}

interface Entry {
  readonly n: number;
  readonly text: string;
}

type Loaded =
  | { readonly key: string; readonly state: 'ready'; readonly panel: ValidPanel }
  | { readonly key: string; readonly state: 'none' }
  | { readonly key: string; readonly state: 'failed'; readonly message: string };

/** The page through `client`, reloaded when who, which page or its context changes. */
function usePage(
  client: EachformBrowserClient | null,
  location: Location | null,
  key: string,
): Loaded | null {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  useEffect(() => {
    const fetchPage = client?.fetchPage?.bind(client);
    if (!fetchPage || !location) return undefined;
    const controller = new AbortController();
    const run = async (): Promise<void> => {
      let next: Loaded;
      try {
        const panel = await fetchPage(
          { surface: 'custom.page', slug: location.slug, pageContext: location.context },
          { signal: controller.signal },
        );
        next = panel ? { key, state: 'ready', panel } : { key, state: 'none' };
      } catch (error) {
        if (controller.signal.aborted) return;
        next = { key, state: 'failed', message: problemText(error) };
      }
      if (!controller.signal.aborted) setLoaded(next);
    };
    void run();
    return () => controller.abort();
    // `key` names who, the page and its context.
  }, [client, key]);
  return loaded?.key === key ? loaded : null;
}

export function PreviewCanvas({
  feature,
  pages,
  fixtures,
  initialSlug,
  draft,
  provisional = false,
  caption,
  live = null,
}: PreviewCanvasProps): ReactNode {
  const groupName = useId();
  const hostComponents = useStudioConfig().components;
  const components = useMemo<Partial<HostComponents>>(
    () => ({ ...hostComponents, Link: PreviewLink }),
    [hostComponents],
  );
  const samples: readonly PreviewSample[] = fixtures?.samples ?? [];
  const firstPage = pages.find((page) => page.slug === initialSlug) ?? pages[0];
  const [who, setWho] = useState(live ? YOU : (samples[0]?.id ?? ''));
  const real = live !== null && who === YOU;
  const startContext = (isReal: boolean): JsonObject =>
    isReal ? (live?.context ?? {}) : (fixtures?.pageContext ?? {});
  const [location, setLocation] = useState<Location | null>(
    firstPage ? { slug: firstPage.slug, context: startContext(real) } : null,
  );
  const [log, setLog] = useState<readonly Entry[]>([]);
  const add = (text: string) =>
    setLog((previous) => [...previous, { n: previous.length + 1, text }]);
  // One client per "who": closing the preview (or switching) drops its copy or overlay.
  const client = useMemo(
    () =>
      draftClient({
        mode: real ? 'live-read-only' : 'synthetic',
        client: live?.client ?? { endpoint: '', instance: null },
        conversation: live?.conversation ?? '',
        source: live?.source ?? { kind: 'draft' },
        feature,
        pages,
        fixtures,
        onWrite: (write) => add(describePreviewWrite(write)),
        onAction: (action) => add(describePreviewAction(action)),
      }),
    // `live` is fixed for a canvas (its parent keys it by draft).
    [real, feature, pages, fixtures],
  );
  const sample = samples.find((candidate) => candidate.id === who);
  const page = pages.find((candidate) => candidate.slug === location?.slug);
  const access = real
    ? ({ allowed: true } as const)
    : page && sample
      ? previewAudience(page, sample)
      : undefined;
  const key = `${who}:${location?.slug ?? ''}:${JSON.stringify(location?.context ?? {})}`;
  const loaded = usePage(access?.allowed ? client : null, location, key);
  const choose = (next: string) => {
    setWho(next);
    if (location) setLocation({ slug: location.slug, context: startContext(next === YOU) });
  };

  const options = [
    ...(live ? [{ id: YOU, label: 'You, with your data' }] : []),
    ...samples.map((candidate) => ({ id: candidate.id, label: candidate.label })),
  ];

  return (
    <div className="ef-preview">
      <div className="ef-preview__controls">
        {options.length > 1 ? (
          <fieldset className="ef-segmented">
            <legend className="ef-segmented__legend">See it as</legend>
            {options.map((option) => (
              <label key={option.id} className="ef-segmented__option">
                <input
                  type="radio"
                  name={groupName}
                  value={option.id}
                  checked={option.id === who}
                  onChange={() => choose(option.id)}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </fieldset>
        ) : null}
        <nav aria-label="Preview pages" className="ef-preview__pages">
          {pages.map((candidate) => (
            <button
              key={candidate.id}
              type="button"
              className="ef-page-tab"
              aria-current={candidate.slug === location?.slug ? 'page' : undefined}
              onClick={() => setLocation({ slug: candidate.slug, context: startContext(real) })}
            >
              {candidate.title}
            </button>
          ))}
        </nav>
      </div>

      {live ? (
        <p
          className={`ef-preview__data${real ? ' ef-preview__data--live' : ''}`}
          data-testid="preview-data"
        >
          {real ? LIVE_NOTE : 'Simulated data for this role'}
        </p>
      ) : null}

      <div
        className={`ef-stage${draft ? ' ef-stage--draft' : ''}${provisional ? ' ef-stage--provisional' : ''}`}
        data-provisional={provisional || undefined}
        data-data={real ? 'live' : 'sample'}
      >
        <p className="ef-stage__caption">
          {caption}, {real ? 'real data' : 'sample data'}
        </p>
        <div data-testid="preview-page" className="ef-sheet" aria-busy={loaded === null}>
          {!page || !access ? (
            <p className="ef-empty">Choose a page.</p>
          ) : !access.allowed ? (
            <output data-testid="preview-blocked" className="ef-sheet__blocked">
              Not shown: {access.reason}
            </output>
          ) : client === null ? (
            <output className="ef-empty">There’s no sample data to preview this page with.</output>
          ) : loaded === null ? (
            <div className="ef-sheet__loading" aria-label="Loading the page">
              <span />
              <span />
              <span />
            </div>
          ) : loaded.state === 'failed' ? (
            <output className="ef-sheet__blocked" data-testid="preview-refused">
              {loaded.message}
            </output>
          ) : loaded.state === 'none' ? (
            <output className="ef-empty" data-testid="preview-none">
              {real
                ? Object.keys(location?.context ?? {}).length === 0
                  ? 'This page is about a record. Open Studio from one (a job, say) to see it with your data, or see it as a sample role.'
                  : 'This page doesn’t show for you here, or the record isn’t there.'
                : 'This page is about a record the sample data doesn’t have.'}
            </output>
          ) : (
            <>
              <h3 className="ef-sheet__title">{page.title}</h3>
              <Navigate value={setLocation}>
                <HostLink value={hostComponents.Link ?? null}>
                  <EachformPage
                    key={key}
                    page={{ slug: page.slug, title: page.title, panel: loaded.panel }}
                    pageContext={location?.context ?? {}}
                    surface="custom.page"
                    client={client}
                    components={components}
                  />
                </HostLink>
              </Navigate>
            </>
          )}
        </div>
      </div>
      {log.length > 0 ? (
        <ul aria-label="What the preview would have done" className="ef-preview__writes">
          {log.map(({ n, text }) => (
            <li key={n}>{text} Only in this preview.</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

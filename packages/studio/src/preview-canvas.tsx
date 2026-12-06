'use client';

// The interactive preview: choose who to see it as and which page, and use the page. With live
// previews on (E4), "You" shows the organization's real data, read only, through the relay; a
// sample role shows the draft's sample data (simulated people, never an impersonation). Either
// way it renders through the production page renderer and the host's own components, so it
// looks the way the published change will, and nothing a form does is saved or run: writes stay
// in this browser and actions are dry runs, listed under the page.

import { EachformPage, EachformPageRoutes, ServerStateProvider, pagePlace } from '@eachform/react';
import type {
  EachformBrowserClient,
  HostComponents,
  JsonObject,
  LinkProps,
  PageHref,
  PageNavigate,
  ValidPanel,
} from '@eachform/react';
import {
  describePreviewAction,
  describePreviewWrite,
  previewAudience,
  previewContextChoices,
  previewContextFor,
} from '@eachform/react/preview';
import type { PreviewContextChoice, PreviewPageSpec, PreviewSample } from '@eachform/react/preview';
import { createContext, use, useCallback, useEffect, useId, useMemo, useState } from 'react';
import type { ComponentType, ReactNode } from 'react';

import { useStudioConfig } from './config.tsx';
import { LIVE_NOTE, draftClient } from './draft-client.ts';
import type { DraftSource } from './draft-client.ts';
import { PreviewBreadcrumbs, draftPageUrl, placedPages } from './draft-places.tsx';
import { problemText } from './request.ts';
import type { StudioClient } from './request.ts';
import type { PreviewFixtureData } from './types.ts';

/** A preview's or draft's writes are never saved: nothing to tell the host. */
const NO_CHANGE = (): void => {};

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

/** Why a page about a record shows nothing, and what to do. */
function noneText(
  real: boolean,
  choices: readonly PreviewContextChoice[],
  context: JsonObject,
): string {
  const empty = choices.find((choice) => choice.options.length === 0);
  const noun = choices[0]?.noun ?? 'record';
  if (real) {
    return Object.keys(context).length === 0
      ? `This page shows one ${noun} at a time. Open Studio from a ${noun} to see it with your data, or see it with sample data.`
      : `This page doesn’t show for you here, or that ${noun} isn’t there.`;
  }
  if (empty) {
    return `This page shows one ${empty.noun} at a time, and the sample data has none yet. Add one on another page of the preview, then open it from there.`;
  }
  return `This page shows one ${noun} at a time, and the sample data doesn’t have the one it was opened with.`;
}

/** “Showing job “…” from the sample data”, with a compact way to show another one. */
function SampleRecords({
  choices,
  context,
  onPick,
}: {
  readonly choices: readonly PreviewContextChoice[];
  readonly context: JsonObject;
  readonly onPick: (choice: PreviewContextChoice, id: string) => void;
}): ReactNode {
  const id = useId();
  const named = choices.flatMap((choice) => {
    const current = choice.options.find((option) => option.id === context[choice.key]);
    return current ? [{ choice, current }] : [];
  });
  if (named.length === 0) return null;
  return (
    <div className="ef-preview__record" data-testid="preview-record">
      {named.map(({ choice, current }) => (
        <p key={choice.key} className="ef-preview__record-line">
          <span>
            Showing {choice.noun}{' '}
            <strong className="ef-preview__record-name">“{current.label}”</strong> from the sample
            data.
          </span>
          {choice.options.length > 1 ? (
            <>
              <label className="ef-visually-hidden" htmlFor={`${id}-${choice.key}`}>
                Show another {choice.noun}
              </label>
              <select
                id={`${id}-${choice.key}`}
                className="ef-select ef-preview__record-select"
                value={current.id}
                onChange={(event) => onPick(choice, event.target.value)}
              >
                {choice.options.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </>
          ) : null}
        </p>
      ))}
    </div>
  );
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
  // Child pages (ADR-0039): links carry their paths, a save returns to its page in the preview.
  const placed = useMemo(() => placedPages(pages), [pages]);
  const { draftPagePath } = useStudioConfig();
  const href = useCallback<PageHref>(
    (path) => draftPageUrl(draftPagePath ?? '{path}', path),
    [draftPagePath],
  );
  const navigate = useCallback<PageNavigate>(
    (_href, route) => setLocation({ slug: route.slug, context: { ...route.context } }),
    [],
  );
  // The records this page is about (a job, a checklist), as the sample data has them.
  const choices = useMemo(
    () =>
      page && fixtures ? previewContextChoices(page, fixtures.records, fixtures.resources) : [],
    [page, fixtures],
  );
  // With sample data, a page about a record shows one the sample data has (and says which).
  const shown: Location | null =
    location && !real
      ? { ...location, context: previewContextFor(choices, location.context) }
      : location;
  const access = real
    ? ({ allowed: true } as const)
    : page && sample
      ? previewAudience(page, sample)
      : undefined;
  const key = `${who}:${shown?.slug ?? ''}:${JSON.stringify(shown?.context ?? {})}`;
  const loaded = usePage(access?.allowed ? client : null, shown, key);
  const pick = (choice: PreviewContextChoice, id: string) => {
    if (shown) setLocation({ slug: shown.slug, context: { ...shown.context, [choice.key]: id } });
  };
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

      {!real && access?.allowed ? (
        <SampleRecords choices={choices} context={shown?.context ?? {}} onPick={pick} />
      ) : null}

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
            <div className="ef-empty" data-testid="preview-none">
              <output>{noneText(real, choices, shown?.context ?? {})}</output>
              {real && samples[0] ? (
                <button
                  type="button"
                  className="ef-button"
                  onClick={() => choose(samples[0]?.id ?? '')}
                >
                  See it with sample data
                </button>
              ) : null}
            </div>
          ) : (
            <>
              <PreviewBreadcrumbs
                pages={placed}
                slug={page.slug}
                title={page.title}
                context={shown?.context ?? {}}
                go={setLocation}
              />
              <h3 className="ef-sheet__title">{page.title}</h3>
              <Navigate value={setLocation}>
                <HostLink value={hostComponents.Link ?? null}>
                  {/* Nothing in a preview is saved: the host is never told the server changed. */}
                  <ServerStateProvider onChange={NO_CHANGE}>
                    <EachformPageRoutes href={href} navigate={navigate}>
                      <EachformPage
                        key={key}
                        page={{
                          slug: page.slug,
                          title: page.title,
                          panel: loaded.panel,
                          ...pagePlace(placed, page.slug),
                        }}
                        pageContext={shown?.context ?? {}}
                        surface="custom.page"
                        client={client}
                        components={components}
                      />
                    </EachformPageRoutes>
                  </ServerStateProvider>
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

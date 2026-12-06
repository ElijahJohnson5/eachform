'use client';

// A draft's page on the host's own page route, for the admin who is drafting it (E4): the host
// renders this for `/custom/<path>?eachform-preview=<conversation>` after checking the person
// may use Studio (anyone else gets its ordinary 404). Everything is read through the Studio
// relay, which answers only the organization's admins: the draft (its pages, its sample data)
// and, when the organization previews with its own data, each page live and read only. Nothing
// a form does is saved and actions are dry runs. Unpublished pages can be seen this way too.

import {
  EachformBreadcrumbs,
  EachformDraftPage,
  EachformPageRoutes,
  pagePlace,
  usePageRoutes,
} from '@eachform/react';
import type {
  DraftOverride,
  HostComponents,
  JsonObject,
  LinkProps,
  PageHref,
  PageNavigate,
  PlacedPage,
} from '@eachform/react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ComponentType, ReactNode } from 'react';

import { LIVE_NOTE, SAMPLE_NOTE, draftClient } from './draft-client.ts';
import { DRAFT_PREVIEW_PARAM } from './draft-param.ts';
import { placedPages } from './draft-places.tsx';
import { readAuthoringView, readBootstrap } from './read.ts';
import { studioRequest } from './request.ts';
import type { StudioClient } from './request.ts';

export interface StudioDraftPageProps {
  /** The conversation, from `?eachform-preview=`. */
  readonly conversation: string;
  readonly slug: string;
  /** The page's route context (the host's parsing of the query, without `eachform-preview`). */
  readonly pageContext?: JsonObject;
  /** The host's components; its `Link` keeps following the draft (adds `eachform-preview`). */
  readonly components?: Partial<HostComponents>;
  /** Same-origin path of the Studio relay. Default `/api/eachform/studio`. */
  readonly endpoint?: string;
  /** A binding the host rendered into the page, if it did. */
  readonly instance?: string;
  /** Class of the page's `<h1>` (the draft's page title), to match the host's own pages. */
  readonly titleClassName?: string;
}

type Loaded =
  | { readonly state: 'loading' }
  | { readonly state: 'missing' }
  | {
      readonly state: 'ready';
      readonly override: DraftOverride;
      readonly title: string;
      readonly pages: readonly PlacedPage[];
    };

const NO_CONTEXT: JsonObject = {};

/** A `Link` that stays on the draft: its target is the draft's page, not what is installed. */
function draftLink(Host: ComponentType<LinkProps>, conversation: string): ComponentType<LinkProps> {
  return function DraftLink(props: LinkProps): ReactNode {
    return <Host {...props} context={{ ...props.context, [DRAFT_PREVIEW_PARAM]: conversation }} />;
  };
}

async function load(
  endpoint: string,
  instance: string | undefined,
  conversation: string,
  slug: string,
  signal: AbortSignal,
): Promise<Loaded> {
  const bootstrap = await studioRequest(
    { endpoint, instance: instance ?? null },
    'capabilities',
    'GET',
    readBootstrap,
    { signal },
  );
  const client: StudioClient = { endpoint, instance: instance ?? bootstrap.instance ?? null };
  const view = await studioRequest(
    client,
    `authoring/conversations/${encodeURIComponent(conversation)}`,
    'GET',
    readAuthoringView,
    { signal },
  );
  const draft = view.draft;
  const page = draft?.preview.pages.find((candidate) => candidate.slug === slug);
  if (!draft || !page) return { state: 'missing' };
  const pageClient = draftClient({
    mode: bootstrap.preview,
    client,
    conversation: view.conversation.id,
    source: { kind: 'draft' },
    feature: draft.preview.feature,
    pages: draft.preview.pages,
    fixtures: draft.preview.fixtures,
  });
  if (pageClient === null) return { state: 'missing' };
  const pages = placedPages(draft.preview.pages);
  return {
    state: 'ready',
    title: page.title,
    pages,
    override: {
      id: view.conversation.id,
      feature: draft.preview.feature,
      slugs: draft.preview.pages.map((candidate) => candidate.slug),
      label: `Draft ${draft.version}`,
      note: bootstrap.preview === 'live-read-only' ? LIVE_NOTE : SAMPLE_NOTE,
      client: pageClient,
      pages,
    },
  };
}

export function StudioDraftPage({
  conversation,
  slug,
  pageContext = NO_CONTEXT,
  components,
  endpoint = '/api/eachform/studio',
  instance,
  titleClassName,
}: StudioDraftPageProps): ReactNode {
  const key = `${endpoint}|${instance ?? ''}|${conversation}|${slug}`;
  const [loaded, setLoaded] = useState<{ readonly key: string; readonly value: Loaded } | null>(
    null,
  );
  useEffect(() => {
    const controller = new AbortController();
    const run = async (): Promise<void> => {
      let value: Loaded;
      try {
        value = await load(endpoint, instance, conversation, slug, controller.signal);
      } catch {
        // Not this admin's organization, not an admin, gone: all the same to the page.
        value = { state: 'missing' };
      }
      if (!controller.signal.aborted) setLoaded({ key, value });
    };
    void run();
    return () => controller.abort();
  }, [key, endpoint, instance, conversation, slug]);
  const linked = useMemo<Partial<HostComponents>>(
    () =>
      components?.Link === undefined
        ? (components ?? {})
        : { ...components, Link: draftLink(components.Link, conversation) },
    [components, conversation],
  );
  // The host's page routes, every URL keeping the draft (ADR-0039): links, breadcrumbs and the
  // return after a (never saved) form.
  const routes = usePageRoutes();
  const hostHref = routes?.href;
  const href = useCallback<PageHref>(
    (path, context) =>
      hostHref === undefined
        ? ''
        : hostHref(path, { ...context, [DRAFT_PREVIEW_PARAM]: conversation }),
    [hostHref, conversation],
  );
  const hostNavigate = routes?.navigate;
  const navigate = useCallback<PageNavigate>(
    (url, route) => {
      if (hostNavigate) hostNavigate(url, route);
      else window.location.assign(url);
    },
    [hostNavigate],
  );
  const value: Loaded = loaded?.key === key ? loaded.value : { state: 'loading' };
  if (value.state === 'loading') {
    return <p aria-busy="true">Loading the draft…</p>;
  }
  if (value.state === 'missing') {
    return (
      <p role="alert">
        This draft page isn’t available. Open the draft in Studio to preview it again.
      </p>
    );
  }
  const page = (
    <>
      <EachformBreadcrumbs
        page={{ title: value.title, ...pagePlace(value.pages, slug) }}
        pageContext={pageContext}
        components={linked}
      />
      <h1 className={titleClassName}>{value.title}</h1>
      <EachformDraftPage
        override={value.override}
        slug={slug}
        title={value.title}
        pageContext={pageContext}
        components={linked}
      />
    </>
  );
  return routes === null ? (
    page
  ) : (
    <EachformPageRoutes href={href} navigate={navigate}>
      {page}
    </EachformPageRoutes>
  );
}

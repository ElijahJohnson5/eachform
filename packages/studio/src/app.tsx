'use client';

// The one Studio app both placements mount: it connects through the relay, then shows Home, the
// Editor, an offered revision or History, routing in its own state. A connection problem is one
// full-screen state with one action; a changed organization clears everything first.

import { useServerStateChange } from '@eachform/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { useStudioConfig } from './config.tsx';
import { DraftReview } from './draft-review.tsx';
import { Editor } from './editor.tsx';
import { History } from './history.tsx';
import { liveChanges, liveVersions } from './live-changes.ts';
import { MenuScreen } from './menu-screen.tsx';
import { OfferView } from './offer.tsx';
import { HomeRoute, Rearrange } from './page-home.tsx';
import { readBootstrap, readFeatures, reportsAuthoring } from './read.ts';
import { CONTEXT_CHANGED, StudioRequestError, problemText, studioRequest } from './request.ts';
import type { StudioClient } from './request.ts';
import { StudioSessionContext } from './session.tsx';
import type { Route, StudioSession } from './session.tsx';
import { ConnectionState, Connecting } from './states.tsx';
import { isPending } from './status.ts';
import type { StudioEntry } from './store.ts';
import type { Bootstrap, FeatureState } from './types.ts';

/** How often Studio follows something under way (a review, a deployment). */
const FOLLOW_MS = 2500;

export interface StudioAppProps {
  readonly endpoint: string;
  /** A binding the host rendered into the page, if it did; else Studio takes the relay's. */
  readonly instance?: string | undefined;
  /** Fallback for a relay that does not report authoring: the features the host can draft. */
  readonly authoring?: readonly string[] | undefined;
  readonly placement: 'page' | 'drawer';
  readonly entry?: StudioEntry;
  /** The heading for the whole of Studio ("Customize FieldOps"). */
  readonly title: string;
  readonly titleId: string;
  /** Drawer mode: the close control. */
  readonly onClose?: () => void;
}

type Connection =
  | { readonly kind: 'connecting' }
  | {
      readonly kind: 'ready';
      readonly bootstrap: Bootstrap;
      readonly authoring: readonly string[] | null;
      readonly blank: boolean;
      readonly readsDrafts: boolean;
    }
  | { readonly kind: 'problem'; readonly code: string; readonly message: string };

const EMPTY_ENTRY: StudioEntry = {};

/** Where Studio opens: arranging the menu it was opened from, else Home. */
const startRoute = (entry: StudioEntry): Route =>
  entry.menu === undefined ? { name: 'home' } : { name: 'menu', menu: entry.menu };

function screen(route: Route): ReactNode {
  switch (route.name) {
    case 'home':
      return <HomeRoute all={route.all === true} startNew={route.start === 'new'} />;
    case 'editor':
      return (
        <Editor
          key={`${route.feature ?? 'something-new'}:${route.conversation ?? 'new'}:${route.prompt ?? ''}`}
          feature={route.feature}
          conversation={route.conversation}
          prompt={route.prompt}
          called={route.called ?? null}
          place={route.place ?? null}
        />
      );
    case 'review':
      return (
        <DraftReview
          key={route.conversation}
          feature={route.feature}
          conversation={route.conversation}
        />
      );
    case 'offer':
      return <OfferView key={route.offer} feature={route.feature} offer={route.offer} />;
    case 'menu':
      return (
        <MenuScreen
          key={`${route.menu}:${route.feature === undefined ? 'find' : (route.feature ?? 'new')}`}
          menu={route.menu}
          {...(route.feature === undefined ? {} : { feature: route.feature })}
        />
      );
    case 'rearrange':
      return (
        <Rearrange
          region={route.region}
          {...(route.feature === undefined ? {} : { feature: route.feature })}
        />
      );
    default:
      return <History key={route.feature} feature={route.feature} />;
  }
}

export function StudioApp({
  endpoint,
  instance,
  authoring,
  placement,
  entry = EMPTY_ENTRY,
  title,
  titleId,
  onClose,
}: StudioAppProps): ReactNode {
  const { provider } = useStudioConfig();
  const [connection, setConnection] = useState<Connection>({ kind: 'connecting' });
  const [attempt, setAttempt] = useState(0);
  const [features, setFeatures] = useState<readonly FeatureState[] | null>(null);
  const [featuresProblem, setFeaturesProblem] = useState<string | null>(null);
  const [route, setRoute] = useState<Route>(() => startRoute(entry));
  const bodyRef = useRef<HTMLDivElement>(null);

  const bound = connection.kind === 'ready' ? (connection.bootstrap.instance ?? null) : null;
  const client = useMemo<StudioClient>(
    () => ({ endpoint, instance: instance ?? bound }),
    [endpoint, instance, bound],
  );

  const fail = useCallback((error: unknown): void => {
    if (error instanceof StudioRequestError && error.code === CONTEXT_CHANGED) {
      // Nothing from the previous organization stays on screen or in state.
      setFeatures(null);
      setRoute({ name: 'home' });
      setConnection({ kind: 'problem', code: error.code, message: error.message });
    }
  }, []);

  // `authoring` is a fallback, read once per connection attempt.
  const fallback = useRef(authoring);
  fallback.current = authoring;
  useEffect(() => {
    const controller = new AbortController();
    const connecting: StudioClient = { endpoint, instance: instance ?? null };
    const connect = async () => {
      try {
        const { read, reported } = await studioRequest(
          connecting,
          'capabilities',
          'GET',
          (value) => {
            const answer = readBootstrap(value);
            return answer ? { read: answer, reported: reportsAuthoring(value) } : undefined;
          },
          { signal: controller.signal },
        );
        // Reported: off (`null`), or these features (`null`: any installed one). Someone who may
        // not draft gets no drafting at all, whatever the host's engine could do.
        const drafts = !read.canDraft
          ? []
          : reported
            ? read.authoring
              ? read.authoring.features
              : []
            : (fallback.current ?? []);
        // New features of the organization's own: only when the relay says so.
        const blank = read.canDraft && reported && read.authoring !== null && read.authoring.blank;
        // Someone who may publish but not draft checks and publishes what teammates saved.
        const readsDrafts =
          !read.canDraft && read.canPublish && reported && read.authoring !== null;
        setConnection({ kind: 'ready', bootstrap: read, authoring: drafts, blank, readsDrafts });
      } catch (error) {
        if (controller.signal.aborted) return;
        setConnection({
          kind: 'problem',
          code: error instanceof StudioRequestError ? error.code : 'studio_unavailable',
          message: problemText(error),
        });
      }
    };
    void connect();
    return () => controller.abort();
  }, [endpoint, instance, attempt]);

  const ready = connection.kind === 'ready';
  const changed = useServerStateChange();
  /** What was live per feature at the last look (`null` before the first). */
  const lastLive = useRef<ReadonlyMap<string, string> | null>(null);
  const refresh = useCallback(async (): Promise<void> => {
    try {
      const next = await studioRequest(client, 'features', 'GET', readFeatures);
      // A version went live, was restored or turned off since the last look: the host's own
      // pages (its navigation) may have changed, so tell it.
      const live = liveVersions(next);
      for (const feature of liveChanges(lastLive.current, live)) changed({ kind: 'live', feature });
      lastLive.current = live;
      setFeatures(next);
      setFeaturesProblem(null);
    } catch (error) {
      fail(error);
      setFeaturesProblem(problemText(error));
    }
  }, [client, fail, changed]);

  useEffect(() => {
    if (ready) void refresh();
  }, [ready, refresh]);

  // Follow what is under way, and look again when the person comes back to the tab.
  const following = features?.some(isPending) ?? false;
  useEffect(() => {
    if (!ready) return undefined;
    const timer = following ? setInterval(() => void refresh(), FOLLOW_MS) : undefined;
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [ready, following, refresh]);

  // Opened again from another place while on Home: Home is about that place again.
  useEffect(() => {
    // Opened from a menu: straight to arranging it.
    setRoute((current) =>
      entry.menu !== undefined
        ? startRoute(entry)
        : current.name === 'home'
          ? { name: 'home' }
          : current,
    );
  }, [entry]);

  const navigate = useCallback((next: Route) => {
    setRoute(next);
    // A new screen starts at its top, with focus on its heading for screen readers.
    requestAnimationFrame(() => {
      bodyRef.current?.scrollTo?.({ top: 0 });
      bodyRef.current?.querySelector<HTMLElement>('[data-screen-heading]')?.focus();
    });
  }, []);

  const session = useMemo<StudioSession | null>(
    () =>
      connection.kind === 'ready'
        ? {
            client,
            bootstrap: connection.bootstrap,
            features,
            featuresProblem,
            refresh,
            fail,
            authoring: connection.authoring,
            authoringBlank: connection.blank,
            readsDrafts: connection.readsDrafts,
            words: { provider, canPublish: connection.bootstrap.canPublish },
            route,
            navigate,
            entry,
            placement,
          }
        : null,
    [
      connection,
      client,
      features,
      featuresProblem,
      refresh,
      fail,
      provider,
      route,
      navigate,
      entry,
      placement,
    ],
  );

  return (
    <div className="ef-app" data-placement={placement}>
      <header className="ef-app__bar">
        {placement === 'page' ? (
          <h1 id={titleId} className="ef-app__title">
            {title}
          </h1>
        ) : (
          <h2 id={titleId} className="ef-app__title" tabIndex={-1}>
            {title}
          </h2>
        )}
        {onClose ? (
          <button
            type="button"
            className="ef-icon-button"
            aria-label={`Close ${title}`}
            onClick={onClose}
          >
            <svg className="ef-icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        ) : null}
      </header>
      <div ref={bodyRef} className="ef-app__body">
        {connection.kind === 'connecting' ? (
          <Connecting />
        ) : connection.kind === 'problem' ? (
          <ConnectionState
            code={connection.code}
            message={connection.message}
            onRetry={() => {
              setConnection({ kind: 'connecting' });
              setAttempt((count) => count + 1);
            }}
          />
        ) : session ? (
          <StudioSessionContext value={session}>{screen(route)}</StudioSessionContext>
        ) : null}
      </div>
    </div>
  );
}

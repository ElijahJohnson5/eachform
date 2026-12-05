'use client';

// What every Studio screen shares once Studio is connected: the relay client, who Studio acts for
// and what the host allows, the organization's features, and Studio's own routing (kept in state,
// never in the host's router or URL).

import { createContext, use } from 'react';
import type { Context } from 'react';

import type { StudioClient } from './request.ts';
import type { StatusWords } from './status.ts';
import type { StudioEntry } from './store.ts';
import type { Bootstrap, FeatureState } from './types.ts';

/** Studio's screens. */
export type Route =
  | { readonly name: 'home' }
  /** A conversation on an installed feature: a remembered one, or a new one with `prompt`. */
  | {
      readonly name: 'editor';
      readonly feature: string;
      readonly conversation: string | null;
      readonly prompt: string | null;
    }
  /** A revision the provider offers: a template to start using, or an update. */
  | { readonly name: 'offer'; readonly feature: string; readonly offer: string }
  | { readonly name: 'history'; readonly feature: string };

export interface StudioSession {
  readonly client: StudioClient;
  readonly bootstrap: Bootstrap;
  /** The organization's features (`null` while loading). */
  readonly features: readonly FeatureState[] | null;
  /** Why the features could not be loaded, if they could not. */
  readonly featuresProblem: string | null;
  /** Loads the features again (after a publish, a restore, or on return to the tab). */
  readonly refresh: () => Promise<void>;
  /** Hands a failure to Studio: a changed organization replaces everything with one state. */
  readonly fail: (error: unknown) => void;
  /** Features Studio can draft changes to: `null` any installed one, empty when drafts are off. */
  readonly authoring: readonly string[] | null;
  readonly words: StatusWords;
  readonly route: Route;
  readonly navigate: (route: Route) => void;
  /** Where Studio was opened from (drawer mode). */
  readonly entry: StudioEntry;
  /** `page` or `drawer`: the drawer is narrower and has its own close button. */
  readonly placement: 'page' | 'drawer';
}

export const StudioSessionContext: Context<StudioSession | null> =
  createContext<StudioSession | null>(null);

export function useStudioSession(): StudioSession {
  const session = use(StudioSessionContext);
  if (!session) throw new Error('Studio screens render inside StudioApp');
  return session;
}

/** Whether Studio can draft changes to `feature`. */
export function canAuthor(session: StudioSession, feature: string): boolean {
  return session.authoring === null || session.authoring.includes(feature);
}

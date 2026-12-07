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
  /**
   * Home. Opened from a page (an entry with a surface) it is about that page first; `all` shows
   * every customization instead, as Home opened anywhere else does, with "Something new" picked
   * when `start` is `new`.
   */
  | { readonly name: 'home'; readonly all?: boolean; readonly start?: 'new' }
  /**
   * A conversation on a feature: a remembered one, or a new one with `prompt`. With `feature:
   * null`, a new feature of the organization's own (ADR-0033), `called` what the person named it.
   */
  | {
      readonly name: 'editor';
      readonly feature: string | null;
      readonly conversation: string | null;
      readonly prompt: string | null;
      readonly called?: string | null;
      /** The host slot the draft is for, when started from "Add something here". */
      readonly place?: string | null;
    }
  /** A revision the provider offers: a template to start using, or an update. */
  | { readonly name: 'offer'; readonly feature: string; readonly offer: string }
  /** A saved draft, read only, to check and publish (someone who may publish but not draft). */
  | { readonly name: 'review'; readonly feature: string; readonly conversation: string }
  /**
   * Rearrange a region of a host screen (ADR-0031): with `feature` the customization its layout
   * lives in (`null`: a new one), without it Studio asks which.
   */
  | { readonly name: 'rearrange'; readonly region: string; readonly feature?: string | null }
  /**
   * Arrange a host menu (ADR-0041): with `feature` the customization its arrangement lives in
   * (`null`: a new one), without it Studio finds it.
   */
  | { readonly name: 'menu'; readonly menu: string; readonly feature?: string | null }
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
  /** Whether Studio can start a new feature of the organization's own (ADR-0033). */
  readonly authoringBlank: boolean;
  /**
   * Whether Studio lists saved drafts to open read only and publish: for someone who may publish
   * but not draft, when the relay has authoring on (D8).
   */
  readonly readsDrafts: boolean;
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

/** A feature as the organization knows it, from the features Studio loaded. */
export function knownFeature(
  session: Pick<StudioSession, 'features'>,
  feature: string | null | undefined,
): FeatureState | undefined {
  return feature ? session.features?.find((candidate) => candidate.feature === feature) : undefined;
}

// Whether the Studio drawer is open, and what it was opened for. One store per page (module
// state in the browser), so a launcher anywhere on the page opens the one drawer mounted in the
// layout without the host wrapping its pages in a provider. Server renders always see it closed.

import { useSyncExternalStore } from 'react';

/** Where Studio was opened from: a host surface and its context (a hint, never authority). */
export interface StudioEntry {
  /** A host surface, e.g. `job.details.sidebar`. */
  readonly surface?: string;
  /** The surface's context, e.g. `{ jobId }`. Previews may use it; the relay never trusts it. */
  readonly context?: Readonly<Record<string, string | number | boolean>>;
  /**
   * What the host calls the page, as it reads after "this": `job page` ("Add to this job
   * page"). Without it Studio says "this page".
   */
  readonly page?: string;
  /** A replaceable region on the page (E6), which "Rearrange this page" opens. */
  readonly region?: string;
  /** A host menu (ADR-0041): Studio opens on arranging it. */
  readonly menu?: string;
  /** The feature whose page this is, on a feature page (a hint, like the rest). */
  readonly feature?: string;
}

export interface DrawerState {
  readonly open: boolean;
  /** Whether a drawer is mounted on this page (a launcher hides itself otherwise). */
  readonly mounted: boolean;
  readonly entry: StudioEntry;
  /** Increments on every `open()`, so the drawer can react to a new request while open. */
  readonly openings: number;
  /**
   * Studio is open but stepped aside so the person can use the page behind it, where a draft
   * shows in place (E4): a small bar brings Studio back.
   */
  readonly peeking: boolean;
}

const CLOSED: DrawerState = {
  open: false,
  mounted: false,
  entry: {},
  openings: 0,
  peeking: false,
};

let state: DrawerState = CLOSED;
const listeners = new Set<() => void>();

function set(next: DrawerState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const drawerStore = {
  get: (): DrawerState => state,
  open: (entry: StudioEntry = {}): void => {
    set({ ...state, open: true, entry, openings: state.openings + 1, peeking: false });
  },
  close: (): void => {
    if (state.open) set({ ...state, open: false, peeking: false });
  },
  /** Steps aside to show the page (only while open). */
  peek: (): void => {
    if (state.open && !state.peeking) set({ ...state, peeking: true });
  },
  /** Comes back from `peek`. */
  unpeek: (): void => {
    if (state.peeking) set({ ...state, peeking: false });
  },
  mount: (): (() => void) => {
    set({ ...state, mounted: true });
    return () => set({ ...CLOSED, openings: state.openings });
  },
};

export function useDrawerState(): DrawerState {
  return useSyncExternalStore(subscribe, drawerStore.get, () => CLOSED);
}

export interface StudioControls {
  /** Opens the Studio drawer, optionally for a surface and its context. */
  readonly open: (entry?: StudioEntry) => void;
  readonly close: () => void;
  readonly isOpen: boolean;
  /** Whether a drawer is mounted on this page. */
  readonly available: boolean;
}

/** Opens and closes the Studio drawer mounted on this page (`<EachformStudioDrawer>`). */
export function useStudio(): StudioControls {
  const current = useDrawerState();
  return {
    open: drawerStore.open,
    close: drawerStore.close,
    isOpen: current.open,
    available: current.mounted,
  };
}

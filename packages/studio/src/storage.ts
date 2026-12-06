// What Studio remembers in this browser: the drawer's width, and which conversation was open per
// feature, keyed by the relay instance (one tenant and actor), so another organization or user in
// the same browser never resumes it, with the revision it started from (so Home can tell a
// conversation that is still open from one a later version closed). Conversations themselves stay
// on the server, read through the relay with its usual checks; a remembered id is only a pointer.
// Storage failures (private mode, quota) are ignored: Studio then just forgets.

const WIDTH_KEY = 'eachform.studio.drawerWidth';
const CONVERSATIONS_KEY = 'eachform.studio.conversations';
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function rememberedWidth(): number | null {
  const value = Number(storage()?.getItem(WIDTH_KEY));
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function rememberWidth(width: number): void {
  try {
    storage()?.setItem(WIDTH_KEY, String(Math.round(width)));
  } catch {
    // Forget it.
  }
}

/** A remembered conversation: its id and the artifact it started from (`null`: a new feature). */
export interface RememberedConversation {
  readonly id: string;
  /** Absent for a pointer remembered by an older Studio (its start is unknown). */
  readonly base?: string | null;
}

function entryOf(value: unknown): RememberedConversation | null {
  if (typeof value === 'string') return UUID.test(value) ? { id: value } : null;
  if (typeof value !== 'object' || value === null) return null;
  const id: unknown = Reflect.get(value, 'id');
  const base: unknown = Reflect.get(value, 'base');
  if (typeof id !== 'string' || !UUID.test(id)) return null;
  return { id, base: typeof base === 'string' ? base : null };
}

function conversations(): Record<string, RememberedConversation> {
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(CONVERSATIONS_KEY) ?? '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).flatMap(([name, value]) => {
        const entry = entryOf(value);
        return entry ? [[name, entry]] : [];
      }),
    );
  } catch {
    return {};
  }
}

const key = (instance: string, feature: string) => `${instance}:${feature}`;

/** The conversation last open for `feature` by this tenant and actor, if any. */
export function rememberedConversation(
  instance: string | null,
  feature: string,
): RememberedConversation | null {
  if (instance === null) return null;
  return conversations()[key(instance, feature)] ?? null;
}

/**
 * Whether a remembered conversation can still go on: it started from what the organization runs
 * now (nothing, for a new feature). Publishing it, or any later change of the installed version,
 * closes it. An older pointer without its start counts as open (the Editor then says otherwise).
 */
export function stillOpen(
  remembered: RememberedConversation,
  active: { readonly artifactDigest: string } | null,
): boolean {
  if (remembered.base === undefined) return true;
  return remembered.base === null ? active === null : active?.artifactDigest === remembered.base;
}

const PLACES_KEY = 'eachform.studio.places';
const PLACE = /^[a-z][a-zA-Z0-9]*(?:[._-][a-zA-Z0-9]+)*$/;

function places(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(PLACES_KEY) ?? '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (pair): pair is [string, string] => typeof pair[1] === 'string' && PLACE.test(pair[1]),
      ),
    );
  } catch {
    return {};
  }
}

/**
 * The host slot a feature's drafts were started for ("Add something here"), so Home opened on
 * that page lists a new feature there before it is published, and its conversation keeps
 * drafting for that place. A hint for Studio only: the relay and the checker decide.
 */
export function rememberedPlace(instance: string | null, feature: string): string | null {
  if (instance === null) return null;
  return places()[key(instance, feature)] ?? null;
}

export function rememberPlace(instance: string | null, feature: string, place: string): void {
  if (instance === null || !PLACE.test(place)) return;
  try {
    storage()?.setItem(
      PLACES_KEY,
      JSON.stringify({ ...places(), [key(instance, feature)]: place }),
    );
  } catch {
    // Forget it.
  }
}

export function rememberConversation(
  instance: string | null,
  feature: string,
  id: string | null,
  base: string | null = null,
): void {
  if (instance === null) return;
  const all: Record<string, RememberedConversation | string> = conversations();
  if (id === null) delete all[key(instance, feature)];
  else all[key(instance, feature)] = { id, base };
  try {
    storage()?.setItem(CONVERSATIONS_KEY, JSON.stringify(all));
  } catch {
    // Forget it.
  }
}

const MENUS_KEY = 'eachform.studio.menus';

function menuFeatures(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(MENUS_KEY) ?? '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (pair): pair is [string, string] => typeof pair[1] === 'string',
      ),
    );
  } catch {
    return {};
  }
}

/**
 * The customization a menu's arrangement was started in (ADR-0041), so "Customize the menu"
 * goes back to it before it is published rather than starting another.
 */
export function rememberedMenuFeature(instance: string | null, menu: string): string | null {
  if (instance === null) return null;
  return menuFeatures()[key(instance, menu)] ?? null;
}

export function rememberMenuFeature(instance: string | null, menu: string, feature: string): void {
  if (instance === null || rememberedMenuFeature(instance, menu) === feature) return;
  try {
    storage()?.setItem(
      MENUS_KEY,
      JSON.stringify({ ...menuFeatures(), [key(instance, menu)]: feature }),
    );
  } catch {
    // Forget it.
  }
}

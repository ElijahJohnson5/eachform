// What Studio remembers in this browser: the drawer's width, and which conversation was open per
// feature, keyed by the relay instance (one tenant and actor), so another organization or user in
// the same browser never resumes it. Conversations themselves stay on the server, read through
// the relay with its usual checks; a remembered id is only a pointer. Storage failures (private
// mode, quota) are ignored: Studio then just forgets.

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

function conversations(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(CONVERSATIONS_KEY) ?? '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string' && UUID.test(entry[1]),
      ),
    );
  } catch {
    return {};
  }
}

const key = (instance: string, feature: string) => `${instance}:${feature}`;

/** The conversation last open for `feature` by this tenant and actor, if any. */
export function rememberedConversation(instance: string | null, feature: string): string | null {
  if (instance === null) return null;
  return conversations()[key(instance, feature)] ?? null;
}

export function rememberConversation(
  instance: string | null,
  feature: string,
  id: string | null,
): void {
  if (instance === null) return;
  const all = conversations();
  if (id === null) delete all[key(instance, feature)];
  else all[key(instance, feature)] = id;
  try {
    storage()?.setItem(CONVERSATIONS_KEY, JSON.stringify(all));
  } catch {
    // Forget it.
  }
}

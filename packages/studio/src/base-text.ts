// Which live version a Studio conversation starts from (ADR-0025), in words: the version, where it
// came from (the provider, or one of this organization's Studio drafts) and since when.

import { formatDay } from './format.ts';
import type { ConversationBase } from './types.ts';

/** `1.1.0, from your Studio draft 2` or `1.0.0 from FieldOps`. */
export function revisionLabel(
  base: Pick<ConversationBase, 'version' | 'origin'>,
  provider: string,
): string {
  return base.origin.kind === 'studio_draft'
    ? `${base.version}, from your Studio draft ${base.origin.draftVersion}`
    : `${base.version} from ${provider}`;
}

/**
 * "Changes start from the live version, 1.1.0, from your Studio draft 2 (live since Dec 4, 2026)."
 * A new feature (no base, ADR-0030) starts from nothing.
 */
export function baseText(
  base: Pick<ConversationBase, 'version' | 'origin' | 'installedAt'> | null,
  provider: string,
): string {
  if (base === null) {
    return 'A new feature of your own: it starts empty, and nothing changes for your team until you publish it.';
  }
  const day = /^\d{4}-\d{2}-\d{2}T/.test(base.installedAt ?? '')
    ? ` (live since ${formatDay(String(base.installedAt).slice(0, 10))})`
    : '';
  return `Changes start from the live version, ${revisionLabel(base, provider)}${day}.`;
}

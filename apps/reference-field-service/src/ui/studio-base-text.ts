// Which installed revision a Studio conversation refines (ADR-0025), in words: the version, where
// it came from (the provider, or one of this organization's Studio drafts) and since when.

import { formatDay } from './format.ts';

export interface ConversationBase {
  readonly version: string;
  readonly installedAt: string | null;
  readonly origin:
    | { readonly kind: 'provider' }
    | { readonly kind: 'studio_draft'; readonly draftVersion: number };
}

/** `1.1.0 (your Studio draft 2)` or `1.0.0 (your provider's revision)`. */
export function revisionLabel(base: Pick<ConversationBase, 'version' | 'origin'>): string {
  return base.origin.kind === 'studio_draft'
    ? `${base.version} (your Studio draft ${base.origin.draftVersion})`
    : `${base.version} (your provider's revision)`;
}

/** "Refining Equipment management 1.1.0 (your Studio draft 2), installed Dec 4, 2026." */
export function baseText(featureTitle: string, base: ConversationBase): string {
  const day = /^\d{4}-\d{2}-\d{2}T/.test(base.installedAt ?? '')
    ? `, installed ${formatDay(String(base.installedAt).slice(0, 10))}`
    : '';
  return `Refining ${featureTitle} ${revisionLabel(base)}${day}.`;
}

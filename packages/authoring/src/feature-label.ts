/**
 * How Studio's refusals name a feature: as Studio Home shows it, never by its id. The name the
 * organization gave its own feature, else one made from the provider's id
 * (`equipment-management` → "Equipment management"), else (an own feature without a name)
 * "your own feature".
 */

import type { AuthoringConversation } from '@eachform/server/studio';

const STUDIO_PREFIX = 'studio-tenant-';

/** `equipment-management` → `Equipment management`. */
function humanize(identifier: string): string {
  const sentence = identifier
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[-_.\s]+/)
    .filter((word) => word !== '')
    .map((word) => word.toLowerCase())
    .join(' ');
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/** The conversation's feature, named for people (mid-sentence). */
export function featureLabel(
  conversation: Pick<AuthoringConversation, 'feature' | 'name' | 'owner'>,
): string {
  const given = conversation.name?.trim();
  if (given) return given;
  if (conversation.owner === 'tenant' || conversation.feature.startsWith(STUDIO_PREFIX)) {
    return 'your own feature';
  }
  return humanize(conversation.feature);
}

/** {@link featureLabel} at the start of a sentence. */
export function featureLabelFirst(
  conversation: Pick<AuthoringConversation, 'feature' | 'name' | 'owner'>,
): string {
  const label = featureLabel(conversation);
  return label.charAt(0).toUpperCase() + label.slice(1);
}

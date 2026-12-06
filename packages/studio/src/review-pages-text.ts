// Review sentences for child pages and return after save (ADR-0039): "Puts “Check out
// equipment” under “Equipment”.", "After saving, “Check out equipment” returns to “Equipment”
// and says “Added {equipment}”."

import type { Review, ReviewChange } from './review-text.ts';

const quoted = (text: string): string => `“${text}”`;

function titleOf(review: Review, id: unknown): string {
  return typeof id === 'string' ? (review.pages.find((page) => page.id === id)?.title ?? id) : '';
}

function titleBySlug(review: Review, slug: unknown): string {
  return typeof slug === 'string'
    ? (review.pages.find((page) => page.slug === slug)?.title ?? slug)
    : '';
}

/** `page_parent`: the page now sits under another (or no longer does). */
export function parentText(change: ReviewChange, review: Review): string {
  const page = quoted(titleOf(review, change.subject));
  return change.after === null
    ? `${page} is no longer under ${quoted(titleOf(review, change.before))}.`
    : `Puts ${page} under ${quoted(titleOf(review, change.after))}: its address and breadcrumbs start there.`;
}

/** `page_done`: where the page's forms go after saving. */
export function returnsText(change: ReviewChange, review: Review): string {
  const page = quoted(titleOf(review, change.subject));
  const returns = Array.isArray(change.after) ? change.after : [];
  const first: unknown = returns[0];
  if (typeof first !== 'object' || first === null) {
    return `After saving, ${page} stays on its form.`;
  }
  const target = quoted(titleBySlug(review, Reflect.get(first, 'page')));
  const message: unknown = Reflect.get(first, 'message');
  const says = typeof message === 'string' ? ` and says ${quoted(message)}` : '';
  return `After saving, ${page} returns to ${target}${says}.`;
}

// How FieldOps' header fits any number of feature pages: the first few sit beside Jobs while
// their labels fit, the rest go under More. Pure, so the split is tested on its own (main-nav.tsx
// draws it).

export interface NavLink {
  readonly href: string;
  readonly label: string;
}

/** At most this many feature pages sit beside Jobs on a wide screen. */
export const MAX_INLINE = 3;
/**
 * Their labels together are at most this many characters (with the user, organization and
 * Sign out, the header stays one row at 1024px). Feature pages name themselves, so a long label
 * goes under More rather than wrapping the header.
 */
export const INLINE_CHARACTERS = 32;

export interface NavGroups {
  /** Beside Jobs on a wide screen. */
  readonly inline: readonly NavLink[];
  /** Under More on a wide screen (on a narrow one, every feature page is under More). */
  readonly more: readonly NavLink[];
}

export function navGroups(features: readonly NavLink[]): NavGroups {
  let used = 0;
  let count = 0;
  for (const link of features) {
    const length = link.label.length;
    if (count === MAX_INLINE || used + length > INLINE_CHARACTERS) break;
    used += length;
    count += 1;
  }
  return { inline: features.slice(0, count), more: features.slice(count) };
}

/** Whether `href` is the page at `pathname` (or a page under it). */
export function isCurrent(href: string, pathname: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

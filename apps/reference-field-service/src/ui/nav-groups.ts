// How FieldOps' header fits any number of feature pages: a few sit beside Jobs, the rest go
// under More. Pure, so the split is tested on its own (main-nav.tsx draws it).

export interface NavLink {
  readonly href: string;
  readonly label: string;
}

/** Up to this many feature pages sit in the header itself on a wide screen. */
export const ALL_INLINE_UP_TO = 4;
/** With more than that, this many stay beside Jobs and the rest go under More. */
export const INLINE_WITH_MORE = 3;

export interface NavGroups {
  /** Beside Jobs on a wide screen. */
  readonly inline: readonly NavLink[];
  /** Under More on a wide screen (on a narrow one, every feature page is under More). */
  readonly more: readonly NavLink[];
}

export function navGroups(features: readonly NavLink[]): NavGroups {
  if (features.length <= ALL_INLINE_UP_TO) return { inline: features, more: [] };
  return {
    inline: features.slice(0, INLINE_WITH_MORE),
    more: features.slice(INLINE_WITH_MORE),
  };
}

/** Whether `href` is the page at `pathname` (or a page under it). */
export function isCurrent(href: string, pathname: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

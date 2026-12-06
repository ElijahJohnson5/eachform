// What Save menu sends (ADR-0041). The usual order is `profile: null`, which drops the menu from
// the draft. In a customization that does nothing but arrange this menu ("Our menu"), dropping it
// would leave an empty plan that can't be published (`plan.empty`), so the admin could never get
// the usual menu back by publishing. There it saves the usual order as an arrangement instead:
// the first link named in its usual place (`usualProfile`), which lays the menu out exactly as
// the usual order does. (An arrangement that names nothing is `plan.navigation.empty`.)

import type { MenuProfile } from '@eachform/react';

import type { AuthoringPreview, MenuOutline } from './types.ts';

/** What of a conversation's view decides it (an `AuthoringView` is one). */
export interface DraftContent {
  readonly draft: { readonly preview: AuthoringPreview } | null;
  readonly installed: { readonly preview: AuthoringPreview } | null;
  readonly menus?: readonly MenuOutline[];
}

/**
 * Whether the draft would hold nothing once `menu` is dropped: no pages, regions or other menus.
 * The preview lists every host slot the draft fills as a region, menus included.
 */
export function arrangesOnly(view: DraftContent, menu: string): boolean {
  const preview = view.draft?.preview ?? view.installed?.preview;
  const menus = new Set([menu, ...(view.menus ?? []).map((other) => other.name)]);
  const regions = (preview?.regions ?? []).filter((region) => !menus.has(region.region));
  if ((preview?.pages.length ?? 0) > 0 || regions.length > 0) return false;
  return !(view.menus ?? []).some((other) => other.name !== menu && other.profile !== null);
}

/**
 * The profile Save menu sends for `profile` (`null`: the usual order), given the usual order as
 * an arrangement (`usual`, from `usualProfile`).
 */
export function profileToSave(
  view: DraftContent,
  menu: string,
  profile: MenuProfile | null,
  usual: MenuProfile | null,
): MenuProfile | null {
  return profile === null && arrangesOnly(view, menu) ? usual : profile;
}

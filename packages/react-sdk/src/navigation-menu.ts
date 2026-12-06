/**
 * A host menu in the browser (ADR-0041): the host renders what `resolveNavigation` gave its
 * layout, and while Studio previews a draft arrangement of that menu in this tab, the same links
 * laid out with the draft's profile instead. The draft can only arrange the links the host
 * already shows this admin (`preview`): it never adds one. Without a preview basis (people who
 * do not use Studio) or a draft, the resolved items are shown as they are.
 */

import type { MenuProfile } from '@eachform/protocol';
import { arrangeMenu } from '@eachform/protocol/menu';
import type { ArrangedItem, MenuCandidate } from '@eachform/protocol/menu';
import { useEffect, useMemo } from 'react';

import { useDraftMenu } from './draft-override.ts';
import { menuBases } from './navigation-basis.ts';

/** What `EachformServer.resolveNavigation` returns (plain JSON, passed to a client component). */
export interface ResolvedNavigationMenu {
  readonly menu: string;
  readonly status: 'default' | 'customized';
  readonly items: readonly ArrangedItem[];
  readonly preview?: {
    readonly definition: {
      readonly entries: readonly { readonly id: string; readonly reserved: boolean }[];
    };
    readonly entries: readonly MenuCandidate[];
    readonly pages: readonly MenuCandidate[];
    readonly profile: MenuProfile | null;
  };
}

/** The menu to render now. */
export interface NavigationMenuView {
  readonly items: readonly ArrangedItem[];
  /** Set while a Studio draft arranges it in this tab: "Draft 3", "Not saved yet". */
  readonly draft: string | null;
}

/** The links to render for `resolved`, with Studio's draft arrangement when it previews one. */
export function useNavigationMenu(resolved: ResolvedNavigationMenu): NavigationMenuView {
  const draft = useDraftMenu(resolved.menu);
  const preview = resolved.preview;
  const profile = draft?.menu.profile;
  const label = draft?.override.label ?? null;
  // Studio in this tab reads what the admin's menu shows (`useMenuBasis`).
  useEffect(
    () =>
      preview === undefined ? undefined : menuBases.publish({ menu: resolved.menu, ...preview }),
    [preview, resolved.menu],
  );
  return useMemo(() => {
    if (preview === undefined || profile === undefined) {
      return { items: resolved.items, draft: null };
    }
    const items = arrangeMenu({
      definition: preview.definition,
      entries: new Map(preview.entries.map((entry) => [entry.key, entry])),
      pages: preview.pages,
      profile,
    });
    return { items, draft: label };
  }, [preview, profile, label, resolved.items]);
}

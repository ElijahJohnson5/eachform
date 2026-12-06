'use client';

// Ways into the menu editor (ADR-0041) from Home: "Customize the menu", offered while the page
// behind Studio shows a host menu this admin may arrange (the host gave its layout a preview
// basis) and Studio has somewhere to keep the arrangement.

import { useMenuBases } from '@eachform/react';
import { useId } from 'react';
import type { ReactNode } from 'react';

import { menuHolder } from './menu-screen.tsx';
import { canAuthor, useStudioSession } from './session.tsx';

/** The menu on the page Studio can arrange, if there is one. */
export function useArrangeableMenu(): string | null {
  const session = useStudioSession();
  const bases = useMenuBases();
  const [menu] = bases.keys();
  if (menu === undefined || session.features === null) return null;
  const holder = menuHolder(session.features, menu);
  const can = holder === undefined ? session.authoringBlank : canAuthor(session, holder.feature);
  return can ? menu : null;
}

/** "Customize the menu" as a button among others. */
export function MenuButton({ quiet = false }: { readonly quiet?: boolean }): ReactNode {
  const { navigate } = useStudioSession();
  const menu = useArrangeableMenu();
  if (menu === null) return null;
  return (
    <button
      type="button"
      className={`ef-button${quiet ? ' ef-button--quiet' : ''}`}
      data-testid="studio-customize-menu"
      onClick={() => navigate({ name: 'menu', menu })}
    >
      Customize the menu
    </button>
  );
}

/** "Customize the menu" as a card on Home. */
export function MenuCard(): ReactNode {
  const { navigate, words } = useStudioSession();
  const menu = useArrangeableMenu();
  const id = useId();
  if (menu === null) return null;
  return (
    <section className="ef-here-card" aria-labelledby={id} data-testid="studio-menu-card">
      <div className="ef-here-card__text">
        <h3 id={id} className="ef-here-card__title">
          {words.provider}’s menu
        </h3>
        <p className="ef-here-card__lead">
          Put what your team uses first, group the rest and hide what nobody needs. The app keeps
          its rules for who sees what.
        </p>
      </div>
      <button
        type="button"
        className="ef-button"
        data-testid="studio-customize-menu"
        onClick={() => navigate({ name: 'menu', menu })}
      >
        Customize the menu
      </button>
    </section>
  );
}

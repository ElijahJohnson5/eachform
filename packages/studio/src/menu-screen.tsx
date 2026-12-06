'use client';

// "Customize the menu" (ADR-0041): Studio's entry for arranging a host menu, opened from Home
// ("Elsewhere in <app>"), from the menu itself (`<StudioLauncher menu="app.navigation">`) or by
// any screen with `navigate({ name: 'menu', menu })`. An organization has one arrangement of a
// menu, kept in one of its customizations: the one that already arranges it, the one this
// browser started it in, or else a new one ("Our menu"). The Editor then opens on it with the
// menu editor beside the conversation.

import { useId } from 'react';
import type { ReactNode } from 'react';

import { Editor } from './editor.tsx';
import { featureName } from './format.ts';
import { canAuthor, useStudioSession } from './session.tsx';
import { rememberedConversation, rememberedMenuFeature, stillOpen } from './storage.ts';
import type { FeatureState } from './types.ts';
import { Busy, Icon } from './ui.tsx';

/** What a new customization for the menu is called (the admin can rename it). */
export const MENU_FEATURE_NAME = 'Our menu';

/** The customization that arranges `menu` now, if one does (one turned off doesn't, ADR-0042). */
export function menuHolder(
  features: readonly FeatureState[],
  menu: string,
): FeatureState | undefined {
  return features.find(
    (feature) =>
      feature.active?.state === 'enabled' && feature.active.slots?.includes(menu) === true,
  );
}

export function MenuScreen({
  menu,
  feature,
}: {
  readonly menu: string;
  /** The customization to arrange it in; `undefined` to find it. */
  readonly feature?: string | null;
}): ReactNode {
  const session = useStudioSession();
  const { client, features, navigate, words } = session;
  const headingId = useId();
  if (features === null) {
    return (
      <div className="ef-state">
        <Busy label="Loading your customizations…" />
      </div>
    );
  }
  const holder = menuHolder(features, menu);
  const remembered = rememberedMenuFeature(client.instance, menu);
  const started = features.find((f) => f.feature === remembered && f.owner === 'tenant');
  const chosen =
    feature !== undefined
      ? feature
      : holder !== undefined
        ? holder.feature
        : started !== undefined
          ? started.feature
          : null;

  if (chosen !== null && canAuthor(session, chosen)) {
    const live = features.find((candidate) => candidate.feature === chosen);
    const saved = rememberedConversation(client.instance, chosen);
    const resume = saved && stillOpen(saved, live?.active ?? null) ? saved.id : null;
    return (
      <Editor
        key={`${menu}:${chosen}`}
        feature={chosen}
        conversation={resume}
        prompt={null}
        menu={menu}
      />
    );
  }
  if (chosen === null && session.authoringBlank) {
    return (
      <Editor
        key={`${menu}:new`}
        feature={null}
        conversation={null}
        prompt={null}
        called={MENU_FEATURE_NAME}
        menu={menu}
      />
    );
  }
  const held = chosen === null ? undefined : features.find((f) => f.feature === chosen);
  return (
    <section className="ef-menu-start" aria-labelledby={headingId} data-testid="menu-start">
      <div className="ef-editor__bar">
        <button
          type="button"
          className="ef-icon-button"
          aria-label="All customizations"
          onClick={() => navigate({ name: 'home' })}
        >
          <Icon name="back" />
        </button>
        <h3 id={headingId} className="ef-region-start__title" data-screen-heading tabIndex={-1}>
          Customize the menu
        </h3>
      </div>
      <div className="ef-menu-start__body">
        <p className="ef-empty">
          {held
            ? `${featureName(held.feature, held.name)}${held.owner === 'tenant' ? '' : `, from ${words.provider},`} arranges the menu, and Studio can’t change it. Ask ${words.provider} to change the menu there.`
            : 'Studio can’t start a new customization here, so there’s nowhere to keep the menu’s order.'}
        </p>
        <button type="button" className="ef-button" onClick={() => navigate({ name: 'home' })}>
          Back to all customizations
        </button>
      </div>
    </section>
  );
}

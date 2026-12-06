'use client';

// "Rearrange <region>" (ADR-0031): Studio's entry for reshaping a region of a host screen, opened
// from the page's Home ("Rearrange this job page", when Customize there names the region:
// `<StudioLauncher region="job.details.main">`) or by any screen with
// `navigate({ name: 'rearrange', region })`. A layout lives in one of the
// organization's customizations, so this first asks which (remembering the answer), then opens
// the Editor on it with the region editor beside the conversation: arrange the cards directly,
// or say it in words.

import { useId, useState } from 'react';
import type { ReactNode } from 'react';

import { Editor } from './editor.tsx';
import { featureName } from './format.ts';
import { canAuthor, useStudioSession } from './session.tsx';
import { rememberedConversation, stillOpen } from './storage.ts';
import type { FeatureState } from './types.ts';
import { Busy, Icon } from './ui.tsx';

const NEW = '';
const CHOICE_KEY = 'eachform.studio.regions';

function rememberedChoice(instance: string | null, region: string): string | null {
  if (instance === null || typeof localStorage === 'undefined') return null;
  try {
    const all: unknown = JSON.parse(localStorage.getItem(CHOICE_KEY) ?? '{}');
    const value =
      typeof all === 'object' && all !== null ? Reflect.get(all, `${instance}:${region}`) : null;
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

function rememberChoice(instance: string | null, region: string, feature: string): void {
  if (instance === null || typeof localStorage === 'undefined') return;
  try {
    const all: unknown = JSON.parse(localStorage.getItem(CHOICE_KEY) ?? '{}');
    const next = typeof all === 'object' && all !== null ? { ...all } : {};
    localStorage.setItem(
      CHOICE_KEY,
      JSON.stringify({ ...next, [`${instance}:${region}`]: feature }),
    );
  } catch {
    // Ask again next time.
  }
}

/** The customizations a layout can live in: ones the team has on, that Studio can change. */
function candidates(features: readonly FeatureState[], authorable: (id: string) => boolean) {
  return features.filter(
    (feature) => feature.active?.state === 'enabled' && authorable(feature.feature),
  );
}

export function RearrangeScreen({
  region,
  feature,
}: {
  readonly region: string;
  /** The customization chosen; `undefined` to ask. */
  readonly feature?: string | null;
}): ReactNode {
  const session = useStudioSession();
  const { client, features, navigate } = session;
  const groupId = useId();
  const options = features ? candidates(features, (id) => canAuthor(session, id)) : [];
  const remembered = rememberedChoice(client.instance, region);
  const preferred = options.find((option) => option.feature === remembered)?.feature;
  const [picked, setChoice] = useState<string | null>(null);
  const choice = picked ?? preferred ?? options[0]?.feature ?? null;

  // Chosen, or remembered: straight to the Editor.
  const chosen = feature !== undefined ? feature : (preferred ?? undefined);
  if (chosen !== undefined) {
    const live = features?.find((candidate) => candidate.feature === chosen);
    const saved = chosen === null ? null : rememberedConversation(client.instance, chosen);
    const resume = saved && stillOpen(saved, live?.active ?? null) ? saved.id : null;
    return (
      // Keyed by the choice alone: the Editor reads `conversation` once, when it mounts. Once
      // it remembers its conversation, `resume` changes, and a key with it would remount the
      // Editor mid-flow (an open publish dialog would vanish with its request).
      <Editor
        key={`${region}:${chosen ?? 'new'}`}
        feature={chosen}
        conversation={resume}
        prompt={null}
        region={region}
      />
    );
  }
  if (features === null) {
    return (
      <div className="ef-state">
        <Busy label="Loading your customizations…" />
      </div>
    );
  }
  const open = (target: string | null) => {
    if (target !== null) rememberChoice(client.instance, region, target);
    navigate({ name: 'rearrange', region, feature: target });
  };
  const canStart = options.length > 0 || session.authoringBlank;
  return (
    <section className="ef-region-start" aria-labelledby={groupId} data-testid="region-start">
      <div className="ef-editor__bar">
        <button
          type="button"
          className="ef-icon-button"
          aria-label="All customizations"
          onClick={() => navigate({ name: 'home' })}
        >
          <Icon name="back" />
        </button>
        <h3 id={groupId} className="ef-region-start__title" data-screen-heading tabIndex={-1}>
          Rearrange this page
        </h3>
      </div>
      {canStart ? (
        <form
          className="ef-region-start__form"
          onSubmit={(event) => {
            event.preventDefault();
            open(choice === NEW ? null : choice);
          }}
        >
          <fieldset className="ef-region-start__choices">
            <legend className="ef-region-start__legend">Keep the layout with</legend>
            <p className="ef-region-start__note">
              A layout belongs to one of your customizations. Its lists can then sit beside this
              page’s cards, and it goes live when you publish it.
            </p>
            {options.map((option) => (
              <label key={option.feature} className="ef-region-start__choice">
                <input
                  type="radio"
                  name={`${groupId}-feature`}
                  value={option.feature}
                  checked={choice === option.feature}
                  onChange={() => setChoice(option.feature)}
                />
                <span>{featureName(option.feature, option.name)}</span>
              </label>
            ))}
            {session.authoringBlank ? (
              <label className="ef-region-start__choice">
                <input
                  type="radio"
                  name={`${groupId}-feature`}
                  value={NEW}
                  checked={choice === NEW}
                  onChange={() => setChoice(NEW)}
                />
                <span>A new customization</span>
              </label>
            ) : null}
          </fieldset>
          <button type="submit" className="ef-button ef-button--primary" disabled={choice === null}>
            Start arranging
          </button>
        </form>
      ) : (
        <p className="ef-empty">
          Studio can’t change any of your customizations here, so there’s nowhere to keep a layout.
        </p>
      )}
    </section>
  );
}

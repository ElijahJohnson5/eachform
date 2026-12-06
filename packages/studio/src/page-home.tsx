'use client';

// Home opened from a page of the app ("Customize" on a job): about that page first. What the
// organization already shows there, each with Change; a prompt that adds something to this page
// (the draft goes in the page's slot, previews in place and is published there); "Rearrange this
// page" where the page has a replaceable region (the region editor, `region-screen.tsx`); and,
// second, the way to everything else. The page is what the host said in the entry (a hint): the
// relay and the plan checker decide what a draft may do.

import { useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { featureName } from './format.ts';
import { CustomizationRow, Home, NEW, Prompt, refinable } from './home.tsx';
import { MenuButton } from './menu-card.tsx';
import { capitalized, pageWord, thisPage } from './page-words.ts';
import { RearrangeScreen } from './region-screen.tsx';
import { useStudioSession } from './session.tsx';
import type { StudioSession } from './session.tsx';
import { rememberedPlace } from './storage.ts';
import type { StudioEntry } from './store.ts';
import type { FeatureState } from './types.ts';
import { Busy } from './ui.tsx';

/**
 * The `home` route: opened from a page (an entry with a surface), that page first and every
 * customization a step away; opened anywhere else, Home as it always was.
 */
export function HomeRoute({
  all,
  startNew,
}: {
  readonly all: boolean;
  readonly startNew: boolean;
}): ReactNode {
  const { entry } = useStudioSession();
  const fromPage = entry.surface !== undefined;
  if (fromPage && !all) return <PageHome />;
  return <Home fromPage={fromPage} startNew={startNew} />;
}

/** Where a feature shows on this page, or `null` when it does not. */
function whereOnPage(feature: FeatureState, entry: StudioEntry, session: StudioSession) {
  const page = thisPage(entry);
  const slots = feature.active?.slots ?? [];
  if (entry.feature === feature.feature) return `${capitalized(page)} is part of it.`;
  // Turned off for the team (ADR-0042): still listed here, so it can be turned on again.
  const off = feature.active?.state === 'disabled';
  if (entry.region !== undefined && slots.includes(entry.region)) {
    return off ? `Arranged ${page} before it was turned off.` : `Arranges ${page}.`;
  }
  if (entry.surface !== undefined && slots.includes(entry.surface)) {
    return off ? `Showed on ${page} before it was turned off.` : `Shows on ${page}.`;
  }
  // A new feature of the organization's own, started here and not published yet.
  if (
    feature.owner === 'tenant' &&
    feature.active === null &&
    entry.surface !== undefined &&
    rememberedPlace(session.client.instance, feature.feature) === entry.surface
  ) {
    return `Drafted for ${page}.`;
  }
  return null;
}

function OnThisPage({
  features,
  entry,
}: {
  readonly features: readonly FeatureState[];
  readonly entry: StudioEntry;
}): ReactNode {
  const session = useStudioSession();
  const id = useId();
  const here = features
    .flatMap((feature) => {
      const where = whereOnPage(feature, entry, session);
      return where === null ? [] : [{ feature, where }];
    })
    .toSorted((a, b) =>
      featureName(a.feature.feature, a.feature.name).localeCompare(
        featureName(b.feature.feature, b.feature.name),
      ),
    );
  return (
    <section className="ef-section" aria-labelledby={id} data-testid="studio-on-this-page">
      <h3 id={id} className="ef-section__title">
        On {thisPage(entry)}
      </h3>
      {here.length === 0 ? (
        <p className="ef-empty">Nothing is customized on {thisPage(entry)} yet.</p>
      ) : (
        <ul className="ef-rows">
          {here.map(({ feature, where }) => (
            <CustomizationRow
              key={feature.feature}
              feature={feature}
              where={where}
              {...(entry.surface === undefined ? {} : { place: entry.surface })}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function RearrangeCard({ region }: { readonly region: string }): ReactNode {
  const { navigate, entry } = useStudioSession();
  const id = useId();
  return (
    <section className="ef-here-card" aria-labelledby={id} data-testid="studio-rearrange">
      <div className="ef-here-card__text">
        <h3 id={id} className="ef-here-card__title">
          Rearrange {thisPage(entry)}
        </h3>
        <p className="ef-here-card__lead">
          Put what your team needs first, side by side or out of the way. The app keeps its rules
          for who sees what.
        </p>
      </div>
      <button
        type="button"
        className="ef-button"
        onClick={() => navigate({ name: 'rearrange', region })}
      >
        Rearrange
      </button>
    </section>
  );
}

function Elsewhere({ onNew }: { readonly onNew: (() => void) | null }): ReactNode {
  const { navigate, words } = useStudioSession();
  const id = useId();
  return (
    <section className="ef-elsewhere" aria-labelledby={id} data-testid="studio-elsewhere">
      <h3 id={id} className="ef-elsewhere__title">
        Elsewhere in {words.provider}
      </h3>
      <p className="ef-hint">
        A page of its own in the menu, the menu’s order, or a change to anything your organization
        has customized.
      </p>
      <div className="ef-elsewhere__actions">
        {onNew ? (
          <button type="button" className="ef-button" onClick={onNew}>
            Build something new
          </button>
        ) : null}
        <MenuButton />
        <button
          type="button"
          className="ef-button ef-button--quiet"
          onClick={() => navigate({ name: 'home', all: true })}
        >
          See all customizations
        </button>
      </div>
    </section>
  );
}

export function PageHome(): ReactNode {
  const session = useStudioSession();
  const { features, featuresProblem, refresh, authoringBlank, bootstrap, entry, navigate } =
    session;
  const input = useRef<HTMLTextAreaElement>(null);
  const headingId = useId();
  const [picked, setPicked] = useState<string | null>(null);
  const page = pageWord(entry);
  if (features === null) {
    return featuresProblem ? (
      <div className="ef-notice ef-notice--danger" role="alert" data-testid="studio-problem">
        <p>{featuresProblem}</p>
        <button type="button" className="ef-button" onClick={() => void refresh()}>
          Try again
        </button>
      </div>
    ) : (
      <div className="ef-state">
        <Busy label={`Loading what is on ${thisPage(entry)}…`} />
      </div>
    );
  }
  const authorable = features.filter((feature) => refinable(session, feature));
  // Studio adds to this page only where the host lets drafts place a panel.
  const place =
    entry.surface !== undefined && bootstrap.authoring?.places.includes(entry.surface) === true
      ? entry.surface
      : null;
  const adding = place !== null && (authoringBlank || authorable.length > 0);
  const target =
    picked !== null &&
    ((picked === NEW && authoringBlank) || authorable.some((f) => f.feature === picked))
      ? picked
      : authoringBlank
        ? NEW
        : (authorable[0]?.feature ?? '');
  // Something new elsewhere: Home for everything, with "Something new" picked.
  const startElsewhere = authoringBlank
    ? () => navigate({ name: 'home', all: true, start: 'new' })
    : null;
  return (
    <div className="ef-home ef-page-home" data-testid="studio-page-home">
      <header className="ef-here" aria-labelledby={headingId}>
        <h2 id={headingId} className="ef-here__title" data-screen-heading tabIndex={-1}>
          {capitalized(thisPage(entry))}
        </h2>
        <p className="ef-here__lead">
          {adding
            ? `Change what your team sees here, or add something they need on every ${page}.`
            : `What your organization has changed here.`}
        </p>
      </header>
      {featuresProblem ? (
        <p className="ef-notice ef-notice--danger" role="alert" data-testid="studio-problem">
          {featuresProblem}
        </p>
      ) : null}
      <OnThisPage features={features} entry={entry} />
      {adding && place !== null ? (
        <Prompt
          features={authorable}
          blank={authoringBlank}
          target={target}
          onTarget={setPicked}
          input={input}
          here={{ page, place }}
        />
      ) : null}
      {entry.region !== undefined ? <RearrangeCard region={entry.region} /> : null}
      <Elsewhere onNew={startElsewhere} />
    </div>
  );
}

/**
 * The `rearrange` route: the region editor in the customization `feature` (`null`: a new one;
 * absent: Studio asks which, or goes to the one this region was last rearranged in).
 */
export function Rearrange({
  region,
  feature,
}: {
  readonly region: string;
  readonly feature?: string | null;
}): ReactNode {
  return (
    <RearrangeScreen
      key={`${region}:${feature === undefined ? 'ask' : (feature ?? 'new')}`}
      region={region}
      {...(feature === undefined ? {} : { feature })}
    />
  );
}

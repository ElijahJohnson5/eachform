'use client';

// Home: say what to change, then the organization's customizations, a blank sheet to start a
// feature of its own, and the provider's templates. The prompt starts a conversation on a feature
// the organization has, or, with "Something new" picked, on a new feature of its own (ADR-0033).
// Opened from a page of the app, Home is about that page first (`page-home.tsx`), and this view
// of everything is a step away ("See all customizations").

import { useId, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';

import { compareVersions, featureName, formatWhen, originText } from './format.ts';
import { StartCard, Templates } from './home-start.tsx';
import { MenuCard } from './menu-card.tsx';
import { thisPage } from './page-words.ts';
import { SavedDrafts } from './saved-drafts.tsx';
import { canAuthor, useStudioSession } from './session.tsx';
import type { StudioSession } from './session.tsx';
import { featureStatus, isOff } from './status.ts';
import { rememberedConversation, stillOpen } from './storage.ts';
import { turnedOffLine } from './turn-off-words.ts';
import { SwitchButton } from './turn-off.tsx';
import type { FeatureOffer, FeatureState } from './types.ts';
import { Busy, Icon, StatusPill } from './ui.tsx';

const MAX_MESSAGE = 2000;
const MAX_NAME = 80;
/** The picker's "Something new" (never a feature id: those are lowercase words and dashes). */
export const NEW = ':something-new';

function isOwn(feature: FeatureState): boolean {
  return feature.owner === 'tenant';
}

export function isCustomization(feature: FeatureState): boolean {
  return isOwn(feature) || feature.active !== null || feature.requests.length > 0;
}

/** Whether Studio can start a conversation on `feature` for this person. */
export function refinable(session: StudioSession, feature: FeatureState): boolean {
  // The organization's own features are not in the host's list: new features allow them.
  // A feature turned off for the team is changed again once it is turned on (ADR-0043).
  if (isOwn(feature)) return session.authoringBlank && feature.active?.state !== 'disabled';
  return feature.active?.state === 'enabled' && canAuthor(session, feature.feature);
}

/** The provider's newest offer above the version the organization runs. */
export function newerOffer(feature: FeatureState): FeatureOffer | undefined {
  const active = feature.active;
  if (!active) return undefined;
  return feature.offers
    .filter((offer) => !offer.origin && compareVersions(offer.version, active.version) > 0)
    .toSorted((a, b) => compareVersions(a.version, b.version))
    .at(-1);
}

/** The page Studio was opened on, for a prompt that adds to it. */
export interface Here {
  /** "job page" (as it reads after "this"). */
  readonly page: string;
  /** The host slot a draft started here is placed in. */
  readonly place: string;
}

interface PromptProps {
  readonly features: readonly FeatureState[];
  readonly blank: boolean;
  readonly target: string;
  readonly onTarget: (target: string) => void;
  readonly input: RefObject<HTMLTextAreaElement | null>;
  /** Opened from a page: the prompt adds to that page. */
  readonly here?: Here;
}

interface PromptWords {
  readonly label: string;
  readonly placeholder: string;
  readonly hint: string;
}

/** The prompt's words: anywhere, or on the page Studio was opened on. */
function promptWords(creating: boolean, here: Here | undefined, live: boolean): PromptWords {
  if (here) {
    return {
      label: `Add something to this ${here.page}`,
      placeholder:
        'Describe it the way you would to a colleague, for example: the equipment we brought, who has each piece and when it is due back.',
      hint: `Studio drafts it on this ${here.page} and shows it ${
        live ? 'with the details you see here' : 'with sample data'
      }. Nothing changes for your team until you publish.`,
    };
  }
  return creating
    ? {
        label: 'What should your new feature do?',
        placeholder:
          'Describe it the way you would to a colleague, for example: track the tools we lend out on each job, who has them and when they are due back.',
        hint: 'Studio drafts a new feature that only your organization has, and shows it with sample data. Nothing changes for your team until you publish. You can rename it later.',
      }
    : {
        label: 'What do you want to change?',
        placeholder:
          'Describe it the way you would to a colleague, for example: add a page that lists equipment out of service.',
        hint: 'Studio drafts the change and shows it with sample data. Nothing changes for your team until you publish.',
      };
}

export function Prompt({ features, blank, target, onTarget, input, here }: PromptProps): ReactNode {
  const { navigate, bootstrap } = useStudioSession();
  const promptId = useId();
  const featureId = useId();
  const nameId = useId();
  const [text, setText] = useState('');
  const [name, setName] = useState('');
  const creating = target === NEW;
  const ready = text.trim() !== '' && target !== '';
  const options = features.length > 0 || !blank;
  const words = promptWords(creating, here, bootstrap.preview === 'live-read-only');
  const place = here ? { place: here.place } : {};
  return (
    <form
      className="ef-prompt"
      data-testid="studio-prompt"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready) return;
        navigate(
          creating
            ? {
                name: 'editor',
                feature: null,
                conversation: null,
                prompt: text.trim(),
                called: name.trim() === '' ? null : name.trim(),
                ...place,
              }
            : {
                name: 'editor',
                feature: target,
                conversation: null,
                prompt: text.trim(),
                ...place,
              },
        );
      }}
    >
      <label
        htmlFor={promptId}
        className="ef-prompt__label"
        {...(here ? {} : { 'data-screen-heading': true, tabIndex: -1 })}
      >
        {words.label}
      </label>
      <div
        className="ef-prompt__box"
        data-new={(creating && !here) || undefined}
        data-here={here ? true : undefined}
      >
        <textarea
          ref={input}
          id={promptId}
          className="ef-prompt__input"
          rows={3}
          maxLength={MAX_MESSAGE}
          placeholder={words.placeholder}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <div className="ef-prompt__row">
          {options ? (
            <>
              <label htmlFor={featureId} className="ef-prompt__in">
                In
              </label>
              <select
                id={featureId}
                className="ef-select"
                value={target}
                onChange={(event) => onTarget(event.target.value)}
              >
                {here && blank ? <option value={NEW}>Something new</option> : null}
                {features.map((candidate) => (
                  <option key={candidate.feature} value={candidate.feature}>
                    {featureName(candidate.feature, candidate.name)}
                  </option>
                ))}
                {blank && !here ? <option value={NEW}>Something new</option> : null}
              </select>
            </>
          ) : null}
          {creating ? (
            <span className="ef-prompt__name">
              <label htmlFor={nameId} className="ef-prompt__in">
                Called
              </label>
              <input
                id={nameId}
                className="ef-input"
                maxLength={MAX_NAME}
                placeholder="New feature"
                autoComplete="off"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </span>
          ) : null}
          <button type="submit" className="ef-button ef-button--primary" disabled={!ready}>
            Start
          </button>
        </div>
      </div>
      <p className="ef-hint">{words.hint}</p>
    </form>
  );
}

/** What the organization runs, in words: its version and where that came from, or why none. */
function lastChange(feature: FeatureState, session: StudioSession): string {
  const { provider } = session.words;
  const current = feature.history.find((revision) => revision.current);
  if (!feature.active) {
    const asked = formatWhen(feature.requests[0]?.requestedAt);
    if (asked) return `Requested ${asked}.`;
    return isOwn(feature) && feature.requests.length === 0 ? 'Not published yet.' : 'Requested.';
  }
  const origin = feature.active.origin
    ? `from your Studio draft ${feature.active.origin.draftVersion}`
    : `from ${provider}`;
  const version = `Version ${feature.active.version}, ${origin}`;
  const off = feature.active.state === 'disabled' ? feature.active.turnedOff : null;
  if (off) return `${version}. ${turnedOffLine(off, provider, formatWhen(off.at))}.`;
  const since = formatWhen(current?.since);
  return `${version}${since ? `. Since ${since}` : ''}.`;
}

export function CustomizationRow({
  feature,
  where,
  place,
}: {
  readonly feature: FeatureState;
  /** Where it shows, when Home is about a page ("Shows on this job page."). */
  readonly where?: string;
  /** The slot its drafts stay placed in, when Home is about a page. */
  readonly place?: string;
}): ReactNode {
  const session = useStudioSession();
  const { navigate, words, client } = session;
  const name = featureName(feature.feature, feature.name);
  const status = featureStatus(feature, words);
  const update = feature.active ? newerOffer(feature) : undefined;
  const authorable = refinable(session, feature);
  // A conversation a later version closed (published from it, or restored past it) is not a
  // draft in progress: Change opens a new one from what the organization runs now.
  const remembered = authorable ? rememberedConversation(client.instance, feature.feature) : null;
  const resume = remembered && stillOpen(remembered, feature.active) ? remembered.id : null;
  // Where it came from, when that is not simply the provider (whose name the version line has).
  const origin =
    feature.origin === 'tenant' || feature.origin === 'template'
      ? originText(feature.origin, words.provider)
      : null;
  return (
    <li
      className={`ef-row${isOff(feature) ? ' ef-row--off' : ''}`}
      data-testid={`customization-${feature.feature}`}
    >
      <div className="ef-row__main">
        <h3 className="ef-row__title">{name}</h3>
        <p className="ef-row__meta">
          {origin ? (
            <span className="ef-row__origin" data-testid="feature-origin">
              {origin}.
            </span>
          ) : null}
          {origin ? ' ' : null}
          {where ? <span data-testid="feature-where">{where} </span> : null}
          <span>{lastChange(feature, session)}</span>
        </p>
        {resume ? <p className="ef-row__note">You have a draft in progress.</p> : null}
      </div>
      <div className="ef-row__status">
        <StatusPill status={status} state={feature.requests[0]?.state} />
      </div>
      <div className="ef-row__actions">
        {authorable ? (
          <button
            type="button"
            className="ef-button"
            aria-label={`${resume ? 'Continue changing' : 'Change'} ${name}`}
            onClick={() =>
              navigate({
                name: 'editor',
                feature: feature.feature,
                conversation: resume,
                prompt: null,
                ...(place ? { place } : {}),
              })
            }
          >
            {resume ? 'Continue' : 'Change'}
          </button>
        ) : null}
        {update ? (
          <button
            type="button"
            className="ef-button"
            aria-label={`See the ${name} update`}
            onClick={() => navigate({ name: 'offer', feature: feature.feature, offer: update.id })}
          >
            Update available
          </button>
        ) : null}
        {feature.history.length > 0 ? (
          <button
            type="button"
            className="ef-button ef-button--quiet"
            aria-label={`History of ${name}`}
            onClick={() => navigate({ name: 'history', feature: feature.feature })}
          >
            <Icon name="clock" />
            History
          </button>
        ) : null}
        <SwitchButton feature={feature} />
      </div>
    </li>
  );
}

/** Back to the Home of the page Studio was opened on. */
function BackToPage(): ReactNode {
  const { entry, navigate } = useStudioSession();
  return (
    <button
      type="button"
      className="ef-button ef-button--quiet ef-home__back"
      data-testid="studio-back-to-page"
      onClick={() => navigate({ name: 'home' })}
    >
      <Icon name="back" />
      Back to {thisPage(entry)}
    </button>
  );
}

/**
 * Every customization, and ways to start something new. `fromPage`: Studio was opened on a page,
 * whose own Home (`page-home.tsx`) is one step back; `startNew` picks "Something new".
 */
export function Home({
  fromPage = false,
  startNew = false,
}: {
  readonly fromPage?: boolean;
  readonly startNew?: boolean;
}): ReactNode {
  const session = useStudioSession();
  const uid = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const { features, featuresProblem, refresh, authoringBlank } = session;
  const [picked, setPicked] = useState<string | null>(startNew ? NEW : null);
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
        <Busy label="Loading your customizations…" />
      </div>
    );
  }
  const customizations = features.filter(isCustomization);
  const templates = features.filter(
    (feature) => !isCustomization(feature) && feature.offers.some((offer) => !offer.origin),
  );
  const authorable = features.filter((feature) => refinable(session, feature));
  const prompting = authorable.length > 0 || authoringBlank;
  // The picked target while it is still there, else the first feature (or something new).
  const target =
    picked !== null &&
    ((picked === NEW && authoringBlank) || authorable.some((f) => f.feature === picked))
      ? picked
      : (authorable[0]?.feature ?? (authoringBlank ? NEW : ''));
  const pickNew = () => {
    setPicked(NEW);
    input.current?.focus();
    input.current?.scrollIntoView?.({ block: 'center' });
  };
  return (
    <div className="ef-home" data-testid="studio-home">
      {fromPage ? <BackToPage /> : null}
      {prompting ? (
        <Prompt
          features={authorable}
          blank={authoringBlank}
          target={target}
          onTarget={setPicked}
          input={input}
        />
      ) : null}
      {featuresProblem ? (
        <p className="ef-notice ef-notice--danger" role="alert" data-testid="studio-problem">
          {featuresProblem}
        </p>
      ) : null}
      {session.readsDrafts ? <SavedDrafts /> : null}
      <section className="ef-section" aria-labelledby={`${uid}-customizations`}>
        <div className="ef-section__head">
          <h2
            id={`${uid}-customizations`}
            className="ef-section__title"
            {...(prompting || session.readsDrafts
              ? {}
              : { 'data-screen-heading': true, tabIndex: -1 })}
          >
            Your customizations
          </h2>
          {session.bootstrap.canDraft ? null : (
            <p className="ef-hint" data-testid="studio-no-drafting">
              {session.bootstrap.canPublish
                ? 'You can publish what teammates drafted, restore and turn off customizations here. Teammates who can draft make changes.'
                : 'Your organization’s customizations and their history. Teammates who can draft and publish make changes.'}
            </p>
          )}
        </div>
        {customizations.length === 0 ? (
          <p className="ef-empty">
            Nothing is customized yet.
            {authoringBlank
              ? templates.length > 0
                ? ' Describe a new feature above, or start from a template below.'
                : ' Describe a new feature above to make your first.'
              : templates.length > 0
                ? ' Start from a template below.'
                : ''}
          </p>
        ) : (
          <ul className="ef-rows">
            {customizations.map((feature) => (
              <CustomizationRow key={feature.feature} feature={feature} />
            ))}
          </ul>
        )}
      </section>
      <MenuCard />
      {/* With nothing to change yet, the prompt itself starts something new. */}
      {authoringBlank && authorable.length > 0 ? <StartCard onStart={pickNew} /> : null}
      {templates.length > 0 ? <Templates features={templates} /> : null}
    </div>
  );
}

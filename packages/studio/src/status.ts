// One status model for everything Studio shows (adaptive experience plan §7.3). The control
// plane's publication state (`publication_status.rs`, through the relay), a draft's build and the
// publish policy's decision (when the control plane has one) become one of a few statuses, each
// with the words the Console uses for the same state and at most one thing to do next. Pure, so
// the wording is tested on its own.

import { formatWhen } from './format.ts';
import type { DraftBuild, FeatureState, Publication } from './types.ts';

export type StatusKind =
  | 'draft'
  | 'checking'
  | 'ready'
  | 'review'
  | 'publishing'
  | 'live'
  | 'blocked'
  | 'denied'
  | 'off'
  | 'none';

export type StatusTone = 'neutral' | 'progress' | 'success' | 'attention' | 'danger';

/** The one thing to do next. */
export type StatusAction =
  /** Check the draft (build it) and publish it. */
  | 'publish'
  /** Check the draft again after a failed check. */
  | 'check-again'
  /** Ask for the same change again (a fresh request). */
  | 'publish-again'
  /** Look again: something outside Studio has to finish first. */
  | 'refresh'
  /** Change the draft in the conversation. */
  | 'edit';

export interface StudioStatus {
  readonly kind: StatusKind;
  /** The pill: the Console's word for the state. */
  readonly label: string;
  /** One sentence for the person, in plain language. */
  readonly sentence: string;
  /** Why, when the control plane or the policy said (a reason, the matched rules). */
  readonly detail: string | null;
  /** A supported way forward, for a denied change. */
  readonly alternative: string | null;
  readonly action: StatusAction | null;
  readonly tone: StatusTone;
}

export interface StatusWords {
  /** The provider's product name. */
  readonly provider: string;
  /** Whether this person may publish (the host's `canPublish`). */
  readonly canPublish: boolean;
}

function status(
  kind: StatusKind,
  label: string,
  sentence: string,
  tone: StatusTone,
  more: Partial<Pick<StudioStatus, 'detail' | 'alternative' | 'action'>> = {},
): StudioStatus {
  return {
    kind,
    label,
    sentence,
    tone,
    detail: more.detail ?? null,
    alternative: more.alternative ?? null,
    action: more.action ?? null,
  };
}

/** Request states that wait for a person at the provider (E1-b adds `review`). */
const REVIEW_STATES = new Set(['awaiting_approval', 'review', 'in_review', 'awaiting_review']);
/** Request states that are over without making the change live. */
const ENDED_STATES = new Set(['refused', 'denied', 'stale', 'failed', 'replaced']);
/** Request states Studio keeps following. */
export const PENDING_STATES: ReadonlySet<string> = new Set([
  ...REVIEW_STATES,
  'deploying',
  'blocked',
]);

function joined(parts: readonly (string | null | undefined)[]): string | null {
  const text = parts
    .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
    .join(' ');
  return text === '' ? null : text;
}

function readyStatus(words: StatusWords, detail: string | null = null): StudioStatus {
  return words.canPublish
    ? status('ready', 'Ready to publish', 'Checked and ready to publish.', 'neutral', {
        detail,
        action: 'publish',
      })
    : status(
        'ready',
        'Ask an admin to publish',
        'Checked. Someone who can publish for your organization can make it live.',
        'neutral',
        { detail },
      );
}

// Decisions come from the control plane as JSON; read them defensively (an older or newer shape
// shows less, never breaks the screen).
function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

/** The policy's reasons as one paragraph, or `null`. */
export function decisionReasons(decision: unknown): string | null {
  const messages = list(field(decision, 'reasons')).flatMap((reason: unknown) => {
    const message = typeof reason === 'string' ? reason : field(reason, 'message');
    return typeof message === 'string' && message !== '' ? [message] : [];
  });
  return messages.length > 0 ? [...new Set(messages)].join(' ') : null;
}

/** The supported changes the policy suggests instead, or `null`. */
export function decisionAlternatives(decision: unknown): string | null {
  const texts = [
    ...list(field(decision, 'alternatives')),
    ...list(field(decision, 'reasons')).map((reason: unknown) => field(reason, 'alternative')),
  ].filter((text: unknown): text is string => typeof text === 'string' && text !== '');
  return texts.length > 0 ? [...new Set(texts)].join(' ') : null;
}

/**
 * Where a publication request stands, as Studio says it. `live`: whether the organization runs a
 * version of the feature already (not for a template it starts using, or a new feature of its own).
 */
export function publicationStatus(
  publication: Publication,
  words: StatusWords,
  live = true,
): StudioStatus {
  const { provider } = words;
  const decision = publication.decision ?? null;
  const reasons = decisionReasons(decision);
  const state = decision?.outcome === 'deny' ? 'denied' : publication.state;
  const unchanged = live ? 'Your live version is unchanged.' : 'Nothing changed for your team.';
  if (REVIEW_STATES.has(state)) {
    return status(
      'review',
      'Waiting for review',
      live
        ? `Waiting for ${provider} review. Your live version keeps running meanwhile.`
        : `Waiting for ${provider} review. Your team gets it once ${provider} approves it.`,
      'attention',
      { detail: joined([reasons ?? publication.reason, publication.nextStep]) },
    );
  }
  switch (state) {
    case 'deploying':
      return status(
        'publishing',
        'Publishing',
        live
          ? 'Publishing… your team keeps the current version until this one is switched on.'
          : 'Publishing… your team gets it once it is switched on.',
        'progress',
      );
    case 'active':
      return status('live', 'Live', 'Live for your team.', 'success');
    case 'blocked':
      return status(
        'blocked',
        'Blocked',
        `${provider} hasn’t finished switching this change on. ${unchanged}`,
        'danger',
        { detail: publication.reason, action: 'refresh' },
      );
    case 'denied':
      return status(
        'denied',
        'Denied',
        `${provider}’s rules don’t allow publishing this change.`,
        'danger',
        {
          detail: reasons ?? publication.reason,
          alternative: decisionAlternatives(decision) ?? 'Change the draft, then publish again.',
          action: 'edit',
        },
      );
    case 'refused':
      return status('denied', 'Refused', `${provider} didn’t approve this change.`, 'danger', {
        detail: publication.reason,
        alternative: 'Change the draft and publish again, or ask them what they need.',
        action: 'edit',
      });
    case 'stale':
      return {
        ...readyStatus(words, 'Something changed after you asked to publish. Publish again.'),
        action: words.canPublish ? 'publish-again' : null,
      };
    case 'failed':
      return status('blocked', 'Failed', `Publishing didn’t finish. ${unchanged}`, 'danger', {
        detail: publication.reason,
        action: words.canPublish ? 'publish-again' : null,
      });
    default:
      // `replaced` and anything newer than this Studio: nothing waits on it.
      return status('none', 'Replaced', 'A later change replaced this one.', 'neutral');
  }
}

export interface DraftStatusInput {
  /** The conversation's last valid draft, or `null` before there is one. */
  readonly draftVersion: number | null;
  /** The conversation's builds, newest first. */
  readonly builds: readonly DraftBuild[];
  /** Whether a version of the feature is live (absent: yes; not for a new feature). */
  readonly live?: boolean;
}

/** The status of a conversation's current draft: draft, checking, ready, then its publication. */
export function draftStatus(input: DraftStatusInput, words: StatusWords): StudioStatus | null {
  if (input.draftVersion === null) return null;
  const build = input.builds.find((candidate) => candidate.draftVersion === input.draftVersion);
  if (!build) {
    return status(
      'draft',
      'Draft',
      'Draft: your team doesn’t see it until you publish.',
      'neutral',
      {
        action: words.canPublish ? 'publish' : null,
      },
    );
  }
  if (build.state === 'failed') {
    return status(
      'blocked',
      'Couldn’t check',
      'This draft didn’t pass the checks, so it can’t be published yet.',
      'danger',
      { detail: build.reason, action: words.canPublish ? 'check-again' : 'edit' },
    );
  }
  if (build.state === 'building' || build.offer === null) {
    return status('checking', 'Checking', 'Checking your changes…', 'progress');
  }
  if (build.publication === null) return readyStatus(words);
  const published = publicationStatus(build.publication, words, input.live ?? true);
  return published.kind === 'none' ? readyStatus(words) : published;
}

/** The newest request that still matters for a feature's status. */
function latestRequest(feature: FeatureState): Publication | undefined {
  return feature.requests.find((request) => !ENDED_STATES.has(request.state)) ?? undefined;
}

/** A feature's status on Home: what its customers have now, and what is under way. */
export function featureStatus(feature: FeatureState, words: StatusWords): StudioStatus {
  const pending = latestRequest(feature);
  if (pending && PENDING_STATES.has(pending.state)) {
    return publicationStatus(pending, words, feature.active !== null);
  }
  if (!feature.active && feature.owner === 'tenant') {
    return status('draft', 'Draft', 'Not published yet: your team doesn’t see it.', 'neutral');
  }
  if (!feature.active) {
    return status('none', 'Not installed', 'Not part of your app yet.', 'neutral');
  }
  if (feature.active.state === 'disabled') return offStatus(feature, words);
  if (feature.active.settled === false && feature.switches?.[0]?.state === 'enabled') {
    return status(
      'publishing',
      'Turning on',
      'Turning on… your team sees it again in a moment.',
      'progress',
    );
  }
  return status('live', 'Live', 'Live for your team.', 'success');
}

/**
 * A turned-off feature (ADR-0042): who turned it off and when, and that its records are kept.
 * Until the app has caught up, it says it is turning off.
 */
function offStatus(feature: FeatureState, words: StatusWords): StudioStatus {
  const off = feature.active?.turnedOff ?? null;
  const when = formatWhen(off?.at);
  const on = when === null ? '' : ` on ${when}`;
  if (off?.by !== 'tenant') {
    return status(
      'off',
      'Off',
      `${words.provider} turned this off for your organization${on}. Only they can turn it on again.`,
      'neutral',
    );
  }
  if (feature.active?.settled === false) {
    return status(
      'publishing',
      'Turning off',
      'Turning off… your team stops seeing it in a moment.',
      'progress',
    );
  }
  const who = off.you === true ? 'You' : 'An admin of your organization';
  return status(
    'off',
    'Off',
    `${who} turned this off for your team${on}. Its records are kept.`,
    'neutral',
  );
}

/** Whether the organization may turn the feature off or on again itself (ADR-0042). */
export type SwitchAction = 'turn-off' | 'turn-on';

/**
 * What an admin can do with one of the organization's own live features: turn it off, or turn it
 * on again after their organization turned it off. `null` for provider features, a feature the
 * provider turned off, anything still publishing, and people who can't publish.
 */
export function switchAction(feature: FeatureState, words: StatusWords): SwitchAction | null {
  const { active } = feature;
  if (!words.canPublish || feature.owner !== 'tenant' || active === null) return null;
  if (feature.requests.some((request) => PENDING_STATES.has(request.state))) return null;
  if (active.state === 'enabled') return 'turn-off';
  return active.turnedOff?.by === 'tenant' ? 'turn-on' : null;
}

/** Whether the feature is turned off for the organization (by anyone). */
export function isOff(feature: FeatureState): boolean {
  return feature.active?.state === 'disabled';
}

/** Whether Studio should keep following a feature (something is under way). */
export function isPending(feature: FeatureState): boolean {
  return (
    feature.requests.some((request) => PENDING_STATES.has(request.state)) ||
    // A turn-off or turn-on the app hasn't caught up with yet.
    (feature.active?.settled === false && (feature.switches?.length ?? 0) > 0)
  );
}

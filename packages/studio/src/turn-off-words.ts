// What turning one of the organization's own features off or on again changes, in plain words
// (ADR-0043): where the team stops (or starts again) seeing it, and which of the app's own
// layouts and menus come back meanwhile. Pure, so the wording is tested on its own.

import type { FeaturePlace, TurnedOff } from './types.ts';

/** "The job page" → "the job page" (mid-sentence); names that aren't sentences keep their case. */
function inSentence(label: string): string {
  return label.startsWith('The ') ? `t${label.slice(1)}` : label;
}

function list(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}`;
}

/** Where the feature shows: "on the job page and in the main menu", or `null` when unknown. */
export function placesPhrase(places: readonly FeaturePlace[] | undefined): string | null {
  const phrases: string[] = [];
  for (const place of places ?? []) {
    if (place.kind === 'pages') {
      const titles = place.titles.slice(0, 3);
      if (titles.length > 0) {
        const quoted = titles.map((title) => `“${title}”`);
        phrases.push(`on ${titles.length === 1 ? 'its page' : 'its pages'} ${list(quoted)}`);
      }
    } else if (place.label !== null) {
      phrases.push(`${place.kind === 'menu' ? 'in' : 'on'} ${inSentence(place.label)}`);
    }
  }
  return phrases.length === 0 ? null : list([...new Set(phrases)]);
}

/**
 * The app's own layouts and menus that come back while the feature is off: "The job page goes
 * back to FieldOps’s layout, and the main menu to FieldOps’s menu." `null` when it changes none.
 */
export function defaultsSentence(
  places: readonly FeaturePlace[] | undefined,
  provider: string,
): string | null {
  const back = (places ?? []).flatMap((place) =>
    (place.kind === 'region' || place.kind === 'menu') && place.label !== null
      ? [{ label: inSentence(place.label), what: place.kind === 'menu' ? 'menu' : 'layout' }]
      : [],
  );
  const [first, ...rest] = back;
  if (first === undefined) return null;
  const head = `${first.label.charAt(0).toUpperCase()}${first.label.slice(1)} goes back to ${provider}’s ${first.what}`;
  const tail = rest.map((item) => `${item.label} to ${provider}’s ${item.what}`);
  return `${[head, ...tail].join(', and ')}.`;
}

export interface SwitchWords {
  readonly title: string;
  readonly body: readonly string[];
  readonly kept: string;
  readonly hint: string;
  readonly confirm: string;
  readonly working: string;
  readonly cancel: string;
}

/** The confirmation of turning `name` off for the team. */
export function turnOffWords(
  name: string,
  places: readonly FeaturePlace[] | undefined,
  provider: string,
): SwitchWords {
  const where = placesPhrase(places);
  const defaults = defaultsSentence(places, provider);
  return {
    title: `Turn off ${name} for your team?`,
    body: [
      `Your team stops seeing ${name}${where ? ` ${where}` : ''}.`,
      ...(defaults ? [defaults] : []),
    ],
    kept: 'Its records are kept; turning it on again brings everything back.',
    hint: `This doesn’t need ${provider}’s review. Admins of your organization can turn it on again here.`,
    confirm: 'Turn off for your team',
    working: 'Turning off…',
    cancel: 'Keep it on',
  };
}

/** The confirmation of turning `name` on again. */
export function turnOnWords(
  name: string,
  version: string,
  places: readonly FeaturePlace[] | undefined,
): SwitchWords {
  const where = placesPhrase(places);
  return {
    title: `Turn ${name} on again?`,
    body: [`Your team sees ${name} again${where ? ` ${where}` : ''}.`],
    kept: 'Everything your team entered while it was on comes back with it.',
    hint: `It’s version ${version}, which your organization already published, so it doesn’t need review again.`,
    confirm: 'Turn on again',
    working: 'Turning on…',
    cancel: 'Keep it off',
  };
}

/**
 * Who turned it off, for a row's meta line: "Turned off by you on Dec 6, 2026", "… by an admin of
 * your organization …" or "… by FieldOps …"; `when` is the formatted day, or `null`.
 */
export function turnedOffLine(off: TurnedOff, provider: string, when: string | null): string {
  const by =
    off.by === 'provider' ? provider : off.you === true ? 'you' : 'an admin of your organization';
  return `Turned off by ${by}${when === null ? '' : ` on ${when}`}`;
}

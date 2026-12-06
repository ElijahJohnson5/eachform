/**
 * Changelog lines of `arrangeMenu` (ADR-0041), in the words a tenant administrator uses for
 * their own menu: "Arranged the main menu: Equipment right after Jobs, Customers and Team under
 * “Tools”, Reports renamed “Insights”, Scheduled jobs hidden", "Gave the main menu its usual
 * order back". Entries are named by the catalog's labels, feature pages by the slug in words
 * ("scheduled-jobs" is "Scheduled jobs"); never ids. Only what differs from the usual order
 * (the menu's entries as the app lists them, then its feature pages) is said.
 */

import type { FeaturePlan, MenuLink, MenuProfile } from '@eachform/protocol';

import type { ArrangeMenuOp } from './types.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

interface MenuWords {
  /** The menu's label (`the main menu`). */
  readonly label: string;
  /** Customizable entry labels by id, in the app's order. */
  readonly entries: ReadonlyMap<string, string>;
  /** The label of the last reserved entry before the customizable ones (`Jobs`), if any. */
  readonly leading: string | undefined;
}

const lowerFirst = (text: string): string =>
  /^[A-Z][a-z]/.test(text) ? `${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;

/** A feature page's slug in words: `scheduled-jobs` is `Scheduled jobs`. */
export function slugWords(slug: string): string {
  const words = slug.split('-').join(' ');
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/** What the catalog says about menu `menu`. */
function menuWords(catalog: unknown, menu: string): MenuWords {
  const capabilities = isRecord(catalog) ? catalog['capabilities'] : undefined;
  const capability = isRecord(capabilities) ? capabilities[`slot:${menu}`] : undefined;
  const label = isRecord(capability) ? capability['label'] : undefined;
  const declared = isRecord(capability) ? capability['menu'] : undefined;
  const list = isRecord(declared) && Array.isArray(declared['entries']) ? declared['entries'] : [];
  const entries = new Map<string, string>();
  let leading: string | undefined;
  for (const entry of list) {
    if (!isRecord(entry) || typeof entry['id'] !== 'string') continue;
    const name = typeof entry['label'] === 'string' ? entry['label'] : entry['id'];
    if (entry['reserved'] === true) {
      if (entries.size === 0) leading = name;
    } else {
      entries.set(entry['id'], name);
    }
  }
  return {
    label: lowerFirst(typeof label === 'string' && label !== '' ? label : menu),
    entries,
    leading,
  };
}

/** A link's own name. */
function ownName(words: MenuWords, link: { entry: string } | { page: string }): string {
  return 'entry' in link ? (words.entries.get(link.entry) ?? link.entry) : slugWords(link.page);
}

/** `a`, `a and b`, `a, b and c`. */
function and(names: readonly string[]): string {
  return names.length <= 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;
}

/** What a profile says about its menu, after the colon; empty when it is the usual menu. */
export function menuArrangementWords(profile: MenuProfile, words: MenuWords): string[] {
  const usual = [...words.entries.keys()];
  // The usual place of a link: entries in the app's order, then pages in the profile's order.
  const rank = (link: MenuLink): number =>
    'entry' in link ? usual.indexOf(link.entry) : usual.length;
  const parts: string[] = [];
  let previous: string | undefined;
  let highest = -1;
  profile.items.forEach((item, index) => {
    if ('group' in item) {
      parts.push(`${and(item.items.map((link) => ownName(words, link)))} under “${item.group}”`);
      previous = `“${item.group}”`;
      highest = Number.POSITIVE_INFINITY;
      return;
    }
    const name = ownName(words, item);
    const place = rank(item);
    if (index === 0 && place !== 0) {
      parts.push(
        words.leading === undefined ? `${name} first` : `${name} right after ${words.leading}`,
      );
    } else if (index > 0 && place < highest) {
      parts.push(`${name} after ${previous ?? 'the rest'}`);
    }
    highest = Math.max(highest, place);
    previous = name;
  });
  const links = profile.items.flatMap((item) => ('group' in item ? item.items : [item]));
  for (const link of links) {
    if (link.label !== undefined && link.label !== ownName(words, link)) {
      parts.push(`${ownName(words, link)} renamed “${link.label}”`);
    }
  }
  for (const link of profile.hidden ?? []) parts.push(`${ownName(words, link)} hidden`);
  return parts;
}

/** Lines of `arrangeMenu`, applied to `before`. */
export function navigationLines(
  op: ArrangeMenuOp,
  before: FeaturePlan,
  catalog: unknown,
): string[] {
  const words = menuWords(catalog, op.menu);
  if (op.profile === null) return [`Gave ${words.label} its usual order back`];
  const parts = menuArrangementWords(op.profile, words);
  if (parts.length === 0) {
    return before.navigation?.[op.menu] === undefined
      ? [`Kept ${words.label} as the app shows it`]
      : [`Gave ${words.label} its usual order back`];
  }
  return [`Arranged ${words.label}: ${parts.join(', ')}`];
}

const PRESENT: Readonly<Record<string, string>> = {
  Arranged: 'Arranges',
  Gave: 'Gives',
  Kept: 'Keeps',
};

/**
 * A draft's change to `menu` against its base, in the present tense for the Changes list:
 * "Arranges the main menu: Equipment right after Jobs, Scheduled jobs hidden".
 */
export function navigationChange(
  menu: string,
  profile: MenuProfile | null,
  base: FeaturePlan,
  catalog: unknown,
): string {
  const [line = ''] = navigationLines({ op: 'arrangeMenu', menu, profile }, base, catalog);
  const [verb = '', ...rest] = line.split(' ');
  return [PRESENT[verb] ?? verb, ...rest].join(' ');
}

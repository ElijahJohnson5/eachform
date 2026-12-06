/**
 * Eval assertions on menu profiles (ADR-0041): what the plan's arrangement of a host menu puts
 * first, groups, renames and hides, and whether it has one. A link is named `entry:<id>` or
 * `page:<slug>`. Structure only, never wording (a group's name is matched ignoring case).
 */

import type { FeaturePlan, MenuLink } from '@eachform/protocol';

export interface MenuAssertion {
  readonly kind: 'menu';
  readonly menu: string;
  /** `none`: the app's usual order (no profile in the plan). */
  readonly profile: 'some' | 'none';
  /** The profile's first top-level item is this link. */
  readonly first?: string;
  /** These links come in this order (top level or in groups, in reading order). */
  readonly order?: readonly string[];
  /** Some group (named `name`, if given) holds every one of these links. */
  readonly grouped?: { readonly name?: string; readonly links: readonly string[] };
  /** This link shows under this name. */
  readonly renamed?: { readonly link: string; readonly label: string };
  /** These links are hidden. */
  readonly hidden?: readonly string[];
  /** These links are not hidden. */
  readonly visible?: readonly string[];
}

const keyOf = (link: { entry: string } | { page: string }): string =>
  'entry' in link ? `entry:${link.entry}` : `page:${link.page}`;

/** Why a menu assertion does not hold on `after`, or `undefined` when it does. */
export function failedMenuAssertion(
  assertion: MenuAssertion,
  after: FeaturePlan,
): string | undefined {
  const profile = after.navigation?.[assertion.menu];
  if (assertion.profile === 'none') {
    return profile === undefined ? undefined : `${assertion.menu} is still arranged`;
  }
  if (profile === undefined) return `${assertion.menu} is not arranged`;
  const said = JSON.stringify(profile);
  const links: MenuLink[] = profile.items.flatMap((item) =>
    'group' in item ? item.items : [item],
  );
  const keys = links.map(keyOf);
  const hidden = new Set((profile.hidden ?? []).map(keyOf));
  const [head] = profile.items;
  if (assertion.first !== undefined) {
    const first = head === undefined || 'group' in head ? undefined : keyOf(head);
    if (first !== assertion.first) return `${assertion.first} is not first: ${said}`;
  }
  const order = assertion.order ?? [];
  const positions = order.map((key) => keys.indexOf(key));
  if (positions.some((p, i) => p === -1 || (i > 0 && p < (positions[i - 1] ?? 0)))) {
    return `${order.join(', ')} are not in that order: ${said}`;
  }
  const grouped = assertion.grouped;
  if (grouped !== undefined) {
    const found = profile.items.some(
      (item) =>
        'group' in item &&
        (grouped.name === undefined || item.group.toLowerCase() === grouped.name.toLowerCase()) &&
        grouped.links.every((key) => item.items.some((link) => keyOf(link) === key)),
    );
    if (!found) return `no group holds ${grouped.links.join(', ')}: ${said}`;
  }
  const renamed = assertion.renamed;
  if (renamed !== undefined) {
    const link = links.find((candidate) => keyOf(candidate) === renamed.link);
    if (link?.label !== renamed.label) return `${renamed.link} is not “${renamed.label}”: ${said}`;
  }
  const shown = (assertion.hidden ?? []).filter((key) => !hidden.has(key));
  if (shown.length > 0) return `${shown.join(', ')} not hidden: ${said}`;
  const gone = (assertion.visible ?? []).filter((key) => hidden.has(key));
  return gone.length > 0 ? `${gone.join(', ')} hidden: ${said}` : undefined;
}

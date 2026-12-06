/**
 * The plan checker's menus (ADR-0041): each arranged menu is a host menu of the contract that
 * the catalog offers to plans, and its profile names only the menu's customizable entries and
 * feature pages, each once. A profile orders, renames, groups and hides; it never adds a host
 * link and never touches a reserved entry. Hiding is presentation: the host still decides who
 * may open each page.
 *
 * Codes (`error` unless noted):
 *
 * - `plan.navigation.unavailable`: not a host menu of the contract, or the catalog does not
 *   offer it to plans
 * - `plan.navigation.entry_unknown`: names an entry the menu does not declare;
 *   `plan.navigation.entry_reserved`: names a reserved entry (it keeps its place, name and
 *   visibility)
 * - `plan.navigation.pages`: names a feature page in a menu that lists none
 * - `plan.navigation.twice`: a link is named twice (placed twice, or placed and hidden)
 * - `plan.navigation.group_twice`: two groups share a name (ignoring case)
 * - `plan.navigation.label_taken` (warning): a new name another link of the menu already has
 * - `plan.navigation.limits`: more than {@link MAX_MENU_GROUPS} groups or
 *   {@link MAX_MENU_NAMES} named links
 * - `plan.navigation.empty`: the profile names nothing (it would be the usual menu)
 * - `plan.navigation.with_guards`: menus and guards in one plan (a guard's compiled build does
 *   not carry UI trees; put them in two features)
 */

import type { FeaturePlan, MenuDefinition, MenuLink, MenuProfile } from '@eachform/protocol';

import type { CheckContext } from './check-support.ts';
import { list, pointerSegment } from './check-support.ts';

/** Most groups one profile has (the protocol's bound). */
export const MAX_MENU_GROUPS = 6;
/** Most links one profile names, placed or hidden (the protocol's bound). */
export const MAX_MENU_NAMES = 64;

/** The menu a slot declares, or `undefined` when it is not a host menu. */
export function menuDefinition(
  ctx: Pick<CheckContext, 'contract'>,
  menu: string,
): MenuDefinition | undefined {
  const slot = Object.hasOwn(ctx.contract.slots, menu) ? ctx.contract.slots[menu] : undefined;
  return slot?.menu;
}

/** The plannable menus of the catalog, by name, sorted. */
function offered(ctx: CheckContext): string[] {
  return Object.values(ctx.catalog.capabilities)
    .flatMap((c) =>
      c?.kind === 'slot' && c.authorable && menuDefinition(ctx, c.name) !== undefined
        ? [c.name]
        : [],
    )
    .toSorted();
}

/** `entry:<id>` or `page:<slug>`. */
export function menuLinkKey(link: { entry: string } | { page: string }): string {
  return 'entry' in link ? `entry:${link.entry}` : `page:${link.page}`;
}

/** Every menu the plan arranges, in name order. */
export function checkNavigation(ctx: CheckContext): void {
  const menus: NonNullable<FeaturePlan['navigation']> = ctx.plan.navigation ?? {};
  if (ctx.plan.navigation !== undefined && ctx.plan.guards !== undefined) {
    ctx.report(
      'plan.navigation.with_guards',
      '/navigation',
      'a plan cannot arrange a menu and add guards yet',
      'Put the menu and the guards in two features.',
    );
  }
  for (const [name, profile] of Object.entries(menus).toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    if (profile !== undefined) checkMenu(ctx, name, profile);
  }
}

/** Each link of the profile with its pointer: placed (top level, then in groups), then hidden. */
function namedLinks(
  profile: MenuProfile,
  at: string,
): { link: MenuLink | { entry: string } | { page: string }; pointer: string }[] {
  const named: { link: MenuLink | { entry: string } | { page: string }; pointer: string }[] = [];
  profile.items.forEach((item, i) => {
    if ('group' in item) {
      item.items.forEach((link, j) => named.push({ link, pointer: `${at}/items/${i}/items/${j}` }));
    } else {
      named.push({ link: item, pointer: `${at}/items/${i}` });
    }
  });
  (profile.hidden ?? []).forEach((link, i) => named.push({ link, pointer: `${at}/hidden/${i}` }));
  return named;
}

function checkMenu(ctx: CheckContext, name: string, profile: MenuProfile): void {
  const { report } = ctx;
  const at = `/navigation/${pointerSegment(name)}`;
  const declared = menuDefinition(ctx, name);
  const capability = ctx.capability(`slot:${name}`);
  if (declared === undefined || !capability?.authorable) {
    report(
      'plan.navigation.unavailable',
      at,
      declared === undefined
        ? `\`${name}\` is not a menu of this app`
        : `menu \`${name}\` is not offered to plans${ctx.reasonFor(`slot:${name}`)}`,
      `Arrange one of the menus this app offers: ${list(offered(ctx))}.`,
    );
    return;
  }
  for (const permission of capability.permissions) ctx.need(permission, at);
  const customizable = declared.entries.filter((entry) => entry.reserved !== true);
  const named = namedLinks(profile, at);
  const seen = new Set<string>();
  for (const { link, pointer } of named) {
    const key = menuLinkKey(link);
    if ('entry' in link) {
      const entry = declared.entries.find((candidate) => candidate.id === link.entry);
      if (entry === undefined) {
        report(
          'plan.navigation.entry_unknown',
          `${pointer}/entry`,
          `menu \`${name}\` has no entry \`${link.entry}\``,
          `Name one of its entries: ${list(customizable.map((e) => e.id))}.`,
        );
      } else if (entry.reserved === true) {
        report(
          'plan.navigation.entry_reserved',
          `${pointer}/entry`,
          `“${entry.label}” is fixed by the app: it keeps its place, name and visibility`,
          'Leave it out of the profile; arrange the other entries around it.',
        );
      }
    } else if (declared.pages === undefined) {
      report(
        'plan.navigation.pages',
        `${pointer}/page`,
        `menu \`${name}\` lists no feature pages`,
        'Name only its entries.',
      );
    }
    if (seen.has(key)) {
      report(
        'plan.navigation.twice',
        pointer,
        `\`${key.slice(key.indexOf(':') + 1)}\` is named twice`,
        'Name every link once: placed where it goes, or hidden.',
      );
    }
    seen.add(key);
  }
  checkGroups(ctx, profile, at, named.length);
  checkLabels(ctx, declared, profile, at);
}

function checkGroups(ctx: CheckContext, profile: MenuProfile, at: string, names: number): void {
  const groups = new Map<string, number>();
  let count = 0;
  profile.items.forEach((item, i) => {
    if (!('group' in item)) return;
    count += 1;
    const key = item.group.toLowerCase();
    if (groups.has(key)) {
      ctx.report(
        'plan.navigation.group_twice',
        `${at}/items/${i}/group`,
        `two groups are called “${item.group}”`,
        'Give every group its own name, or put the links in one group.',
      );
    }
    groups.set(key, i);
  });
  if (count > MAX_MENU_GROUPS || names > MAX_MENU_NAMES) {
    ctx.report(
      'plan.navigation.limits',
      at,
      `a menu profile has at most ${MAX_MENU_GROUPS} groups and names at most ${MAX_MENU_NAMES} links`,
      'Fold some groups together, or leave links in their usual place.',
    );
  }
  if (names === 0) {
    ctx.report(
      'plan.navigation.empty',
      at,
      'the profile names nothing, so the menu would look as usual',
      'Place, rename or hide at least one link, or remove the menu from the plan.',
    );
  }
}

/** A new name another entry of the menu already shows (a warning: two links read alike). */
function checkLabels(
  ctx: CheckContext,
  declared: MenuDefinition,
  profile: MenuProfile,
  at: string,
): void {
  const ownLabels = new Map(declared.entries.map((entry) => [entry.label.toLowerCase(), entry.id]));
  const renamed = new Map<string, string>();
  for (const { link, pointer } of namedLinks(profile, at)) {
    if (!('label' in link) || link.label === undefined) continue;
    const key = link.label.toLowerCase();
    const owner = ownLabels.get(key);
    const other = renamed.get(key);
    const self = 'entry' in link ? link.entry : undefined;
    if ((owner !== undefined && owner !== self) || other !== undefined) {
      ctx.report(
        'plan.navigation.label_taken',
        `${pointer}/label`,
        `another link of the menu is already called “${link.label}”`,
        'Pick a name no other link has, so people can tell them apart.',
        'warning',
      );
    }
    renamed.set(key, menuLinkKey(link));
  }
}

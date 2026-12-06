/**
 * Resolving a host menu for a server-rendered layout (ADR-0041).
 *
 * The tenant's profile of a menu is what one installed feature serves in the menu's slot (a
 * signed artifact's `menu` tree). The host first decides which links this person sees: each
 * host entry by its roles and `visible` rule, and the feature pages `listNavigation` lists (each
 * authorized with `navigate`). The profile then only arranges, renames, groups and leaves out
 * those links (`arrangeMenu`): it can never show a link the host would not show this person.
 *
 * Latency: when the signed installation index proves the tenant has no profile, the runtime is
 * not asked for one; otherwise the call has the menu's short timeout (default 450 ms). Anything
 * that is not one clean profile (none installed, two, a withheld or invalid one, an outage, a
 * slow runtime) is the host's usual menu. Never throws for tenant state or runtime failures: the
 * usual menu is the host's own, so falling back to it is the closed state.
 */

import { arrangeMenu, menuProfileOf, menuTreeProblems } from '@eachform/protocol';
import type { ArrangedItem, MenuCandidate, MenuProfile } from '@eachform/protocol';

import { withTimeout } from './async.ts';
import {
  DEFAULT_RESOURCE_TIMEOUT_MS,
  RouteError,
  resolveSlot,
  splitResolvedContext,
} from './browser-route.ts';
import type { TrustedContext } from './context.ts';
import { newDiagnosticId, newTraceId } from './context.ts';
import { describeError } from './logger.ts';
import { listNavigation } from './page-route.ts';
import type { RegisteredMenu, RegisteredMenuEntry, RegisteredSlot } from './registry.ts';
import { awaitWarmUp } from './runtime-client.ts';
import type { ServerState } from './server-state.ts';
import { pageDependencies, slotDependencies } from './server-state.ts';

/** Options of `EachformServer.resolveNavigation`. */
export interface ResolveNavigationOptions {
  /** The menu; default the only registered one. */
  readonly menu?: string;
  /**
   * Include what Studio lays a draft out with (`preview`): the links this person may see and
   * the installed profile. Pass it for people who use Studio (admins); others get only `items`.
   */
  readonly preview?: boolean;
  readonly signal?: AbortSignal;
}

/** Why a menu is the host's usual one. */
export type MenuDefaultReason =
  /** No installed feature arranges the menu for this tenant. */
  | 'no_profile'
  /** More than one does (the runtime and publish refuse this): neither applies. */
  | 'conflict'
  /** The profile was withheld by the runtime or refused by the host's checks. */
  | 'withheld'
  /** The runtime could not answer in time (down, slow, wrong key, invalid answer). */
  | 'unavailable'
  /** No signed-in user. */
  | 'signed_out';

/** What Studio's in-place preview lays a draft menu out with (admins only). */
export interface MenuPreviewBasis {
  /** Entry ids in the host's order, reserved ones marked. */
  readonly definition: {
    readonly entries: readonly { readonly id: string; readonly reserved: boolean }[];
  };
  /** The host entries this person may see. */
  readonly entries: readonly MenuCandidate[];
  /** The feature pages this person may see, in their usual order. */
  readonly pages: readonly MenuCandidate[];
  /** The installed profile, if one applies. */
  readonly profile: MenuProfile | null;
}

/** Result of `EachformServer.resolveNavigation`: plain JSON, safe to pass to a client component. */
export interface NavigationMenu {
  readonly menu: string;
  readonly status: 'default' | 'customized';
  /** Why it is the usual menu (`status: 'default'`). */
  readonly reason?: MenuDefaultReason;
  /** The feature whose profile this is (`status: 'customized'`). */
  readonly feature?: string;
  /** For `unavailable`: quote it to support. */
  readonly diagnosticId?: string;
  /** The menu to render, in order: links and named groups of links. */
  readonly items: readonly ArrangedItem[];
  /** With `preview: true`: what a Studio draft is laid out with. */
  readonly preview?: MenuPreviewBasis;
}

function lookUpMenu(
  state: ServerState,
  name: string | undefined,
): { slot: RegisteredSlot; menu: RegisteredMenu } {
  const menus = [...state.slots.values()].filter((slot) => slot.menu !== undefined);
  const slot =
    name === undefined ? (menus.length === 1 ? menus[0] : undefined) : state.slots.get(name);
  // A host programming error (the layout names a menu it never registered), not tenant state.
  if (slot?.menu === undefined) {
    throw new Error(
      name === undefined
        ? 'resolveNavigation needs { menu } unless exactly one menu is registered'
        : `menu ${name} is not registered`,
    );
  }
  return { slot, menu: slot.menu };
}

/** Whether this person sees `entry`: its roles, then the host's own rule (exactly `true`). */
async function sees(
  state: ServerState,
  entry: RegisteredMenuEntry,
  context: TrustedContext,
  host: unknown,
): Promise<boolean> {
  if (
    entry.roles !== undefined &&
    !entry.roles.some((role) => context.actor.roles.includes(role))
  ) {
    return false;
  }
  if (entry.visible === undefined) return true;
  const timeoutMs = state.slotRoute.resourceTimeoutMs ?? DEFAULT_RESOURCE_TIMEOUT_MS;
  try {
    const shown = await withTimeout(
      timeoutMs,
      async () => entry.visible?.({ context, host }),
      () => new Error(`visible timed out after ${timeoutMs} ms`),
    );
    return shown === true;
  } catch (error) {
    state.logger.warn('eachform.navigation.visible_failed', {
      entry: entry.id,
      detail: describeError(error),
    });
    return false;
  }
}

/** The profile one installed feature serves for the menu, or why there is none. */
async function profileFor(
  state: ServerState,
  slot: RegisteredSlot,
  menu: RegisteredMenu,
  trusted: TrustedContext,
  signal: AbortSignal | undefined,
): Promise<
  | { readonly profile: MenuProfile; readonly feature: string }
  | { readonly reason: MenuDefaultReason; readonly diagnosticId?: string }
> {
  if (state.installationIndex?.provesNoPanel(trusted.tenantId, slot.name) === true) {
    return { reason: 'no_profile' };
  }
  const deps = slotDependencies(state);
  const traceId = newTraceId();
  try {
    await awaitWarmUp(deps.pendingWarmUp?.(), signal);
    const timeout = AbortSignal.timeout(menu.timeoutMs);
    const both = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const resolution = await resolveSlot(deps, { signal: both }, slot, trusted, {}, traceId);
    const features = [...new Set(resolution.panels.map((panel) => panel.feature))];
    const [panel] = resolution.panels;
    if (panel === undefined) return { reason: 'no_profile' };
    if (features.length > 1 || resolution.panels.length > 1) {
      deps.logger.warn('eachform.navigation.conflict', {
        traceId,
        menu: slot.name,
        features: features.toSorted().join(' '),
      });
      return { reason: 'conflict' };
    }
    const profile = menuProfileOf(panel.tree);
    const problems =
      Object.keys(panel.tree.data).length > 0
        ? ['a menu profile reads no data']
        : menuTreeProblems(panel.tree, {
            entries: menu.entries,
            ...(menu.pages === undefined ? {} : { pages: menu.pages.surface }),
          });
    if (profile === null || problems.length > 0) {
      deps.logger.warn('eachform.navigation.refused', {
        traceId,
        menu: slot.name,
        feature: panel.feature,
        detail: problems.join('; '),
      });
      return { reason: 'withheld' };
    }
    deps.logger.info('eachform.navigation.customized', {
      traceId,
      menu: slot.name,
      feature: panel.feature,
    });
    return { profile, feature: panel.feature };
  } catch (error) {
    const diagnosticId = newDiagnosticId();
    deps.logger.warn('eachform.navigation.unavailable', {
      traceId,
      diagnosticId,
      menu: slot.name,
      detail: error instanceof RouteError ? error.log : describeError(error),
    });
    return { reason: 'unavailable', diagnosticId };
  }
}

export async function resolveNavigation(
  state: ServerState,
  resolved: unknown,
  options: ResolveNavigationOptions = {},
): Promise<NavigationMenu> {
  const { slot, menu } = lookUpMenu(state, options.menu);
  if (resolved === null || resolved === undefined) {
    return { menu: slot.name, status: 'default', reason: 'signed_out', items: [] };
  }
  const { trusted, host } = splitResolvedContext(resolved);
  const [visible, pages, found] = await Promise.all([
    Promise.all(menu.entries.map(async (entry) => sees(state, entry, trusted, host))),
    menu.pages === undefined
      ? Promise.resolve([])
      : listNavigation(pageDependencies(state), resolved, {
          surface: menu.pages.surface,
          ...(options.signal ? { signal: options.signal } : {}),
        }),
    profileFor(state, slot, menu, trusted, options.signal),
  ]);
  const entries = menu.entries.flatMap((entry, index): MenuCandidate[] =>
    visible[index] === true
      ? [{ key: `entry:${entry.id}`, label: entry.label, href: entry.href }]
      : [],
  );
  const href = menu.pages?.href;
  const pageLinks =
    href === undefined
      ? []
      : pages.map((page): MenuCandidate => ({
          key: `page:${page.slug}`,
          label: page.label,
          href: href(page.slug),
        }));
  const definition = {
    entries: menu.entries.map((entry) => ({ id: entry.id, reserved: entry.reserved })),
  };
  const profile = 'profile' in found ? found.profile : null;
  const items = arrangeMenu({
    definition,
    entries: new Map(entries.map((entry) => [entry.key, entry])),
    pages: pageLinks,
    profile,
  });
  const preview =
    options.preview === true ? { preview: { definition, entries, pages: pageLinks, profile } } : {};
  if ('profile' in found) {
    return { menu: slot.name, status: 'customized', feature: found.feature, items, ...preview };
  }
  return {
    menu: slot.name,
    status: 'default',
    reason: found.reason,
    ...(found.diagnosticId === undefined ? {} : { diagnosticId: found.diagnosticId }),
    items,
    ...preview,
  };
}

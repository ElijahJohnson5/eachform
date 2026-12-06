/**
 * Host menus (ADR-0041).
 *
 * A **menu** is a slot the contract marks `menu: { entries, pages }`. What one installed feature
 * puts in it is that tenant's profile of the menu: a UI tree whose only node is a `menu` node
 * that orders, renames, groups and hides the menu's customizable entries and the tenant's
 * feature pages. Profiles come only from signed artifacts; there is no host code per tenant.
 *
 * Each entry is the host's: its id, label and link, and the roles (or the host's own `visible`
 * rule) that already decide who sees it. A `reserved` entry (Jobs, Customize) keeps its place,
 * label and visibility whatever a profile says. A profile is presentation only: it never shows a
 * link to someone the host would not show it to, and a hidden link's page still opens for
 * everyone the host allows (the page's own route checks access, as always).
 */

import { EachformConfigError } from './errors.ts';
import type {
  CatalogOptions,
  MenuVisibleArgs,
  RegisteredMenu,
  RegisteredMenuEntry,
} from './registry.ts';
import { jsonSchema } from './schema.ts';
import type { ServerState } from './server-state.ts';
import { registerSlot } from './server-surfaces.ts';

/** A menu entry id: kebab-case, at most 32 characters (protocol `menuEntryId`). */
const ENTRY_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/u;
/** Most entries one menu declares (the contract's bound). */
const MAX_ENTRIES = 24;
/** A role name (protocol `roleName`). */
const ROLE = /^[a-z][a-z0-9_.:-]*$/u;
/** Default wait for the runtime before a menu shows its default, in ms. */
export const DEFAULT_MENU_TIMEOUT_MS = 450;
/** A menu's slot context: nothing (a menu is the same on every page). */
const MENU_CONTEXT = jsonSchema({ type: 'object', additionalProperties: false, properties: {} });

/** Options of {@link navEntry}. */
export interface NavEntryOptions<THost = undefined> {
  /** The label the host shows (1-32 characters). */
  readonly label: string;
  /** Where it links (a path of the host app). */
  readonly href: string;
  /** A tenant's profile cannot move, rename or hide it. Reserved entries lead or trail the menu. */
  readonly reserved?: boolean;
  /**
   * The roles that see it (from the host's verified session): the roles that already gate the
   * page it opens. Default every role. Declared in the catalog, so Studio knows who sees what.
   */
  readonly roles?: readonly string[];
  /**
   * The host's own rule, when roles are not enough: whether this person sees the entry. Only
   * exactly `true` shows it. Its page's route still checks access on every request.
   */
  readonly visible?: (args: MenuVisibleArgs<THost>) => boolean | Promise<boolean>;
}

/** One host entry of a menu (see {@link navEntry}). */
export interface NavEntry<THost = undefined> extends NavEntryOptions<THost> {
  /** Stable id (kebab-case), e.g. `team`. Profiles name entries by it. */
  readonly id: string;
}

/** A host entry of a menu: its stable id, label, link and who sees it. */
export function navEntry<THost = undefined>(
  id: string,
  options: NavEntryOptions<THost>,
): NavEntry<THost> {
  return { id, ...options };
}

/** Options of `EachformServer.navigation`. */
export interface NavigationOptions<THost = undefined> {
  readonly version: string;
  readonly description: string;
  /** Short name people read in Studio and the Console (e.g. `The main menu`). */
  readonly label: string;
  /** The host's entries in the order of its default menu, 1-24. */
  readonly entries: readonly NavEntry<THost>[];
  /**
   * The page surface whose feature pages the menu lists (registered with `navigation`), and the
   * link of a page by slug. Omit for a menu of host entries only.
   */
  readonly pages?: { readonly surface: string; readonly href: (slug: string) => string };
  /**
   * How long a render waits for the runtime before showing the default menu, in ms (100-5 000).
   * Default 450: a menu is on every page.
   */
  readonly timeoutMs?: number;
  /** Capability Catalog metadata. `authorable: true` lets plans arrange the menu. */
  readonly catalog?: CatalogOptions;
}

function checkLabel(at: string, label: unknown): string {
  if (
    typeof label !== 'string' ||
    label.trim() !== label ||
    label.length === 0 ||
    label.length > 32
  ) {
    throw new EachformConfigError(
      `${at}: label must be 1-32 characters without surrounding spaces`,
    );
  }
  return label;
}

function checkEntry<THost>(
  menu: string,
  entry: NavEntry<THost>,
  seen: Set<string>,
): RegisteredMenuEntry {
  const at = `navigation ${menu} entry ${entry.id}`;
  if (typeof entry.id !== 'string' || !ENTRY_ID.test(entry.id) || entry.id.length > 32) {
    throw new EachformConfigError(`${at}: an entry id is kebab-case, at most 32 characters`);
  }
  if (seen.has(entry.id)) throw new EachformConfigError(`${at}: listed twice`);
  seen.add(entry.id);
  if (
    typeof entry.href !== 'string' ||
    !entry.href.startsWith('/') ||
    entry.href.startsWith('//')
  ) {
    throw new EachformConfigError(`${at}: href must be a path of the app (starting with one /)`);
  }
  if (
    entry.roles !== undefined &&
    (entry.roles.length === 0 || entry.roles.some((role) => !ROLE.test(role)))
  ) {
    throw new EachformConfigError(`${at}: roles must list role names (or be left out)`);
  }
  return {
    id: entry.id,
    label: checkLabel(at, entry.label),
    href: entry.href,
    reserved: entry.reserved === true,
    roles: entry.roles === undefined ? undefined : [...new Set(entry.roles)],
    // THost only types the host's own rule; the SDK passes the host object through untouched.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
    visible: entry.visible as RegisteredMenuEntry['visible'],
  };
}

/** Reserved entries only lead or trail the menu (the protocol's rule). */
function checkReservedPlaces(menu: string, entries: readonly RegisteredMenuEntry[]): void {
  let phase = 0;
  for (const entry of entries) {
    if (entry.reserved) {
      if (phase === 1) phase = 2;
    } else if (phase === 2) {
      throw new EachformConfigError(
        `navigation ${menu}: entry ${entry.id} comes after a trailing reserved entry; reserved entries only lead or trail the menu`,
      );
    } else {
      phase = 1;
    }
  }
}

/** `EachformServer.navigation`: the slot with its menu. */
export function registerNavigation<THost>(
  state: ServerState,
  name: string,
  options: NavigationOptions<THost>,
): void {
  const at = `navigation ${name}`;
  if (options.entries.length === 0) {
    throw new EachformConfigError(`${at}: entries must list 1-${MAX_ENTRIES} entries`);
  }
  if (options.entries.length > MAX_ENTRIES) {
    throw new EachformConfigError(`${at}: entries must list 1-${MAX_ENTRIES} entries`);
  }
  const seen = new Set<string>();
  const entries = options.entries.map((entry) => checkEntry(name, entry, seen));
  checkReservedPlaces(name, entries);
  const label = checkLabel(at, options.label);
  const timeoutMs = options.timeoutMs ?? DEFAULT_MENU_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 5000) {
    throw new EachformConfigError(`${at}: timeoutMs must be an integer from 100 to 5000`);
  }
  const pages = options.pages;
  if (pages !== undefined) {
    const surface = state.pageSurfaces.get(pages.surface);
    if (surface?.navigation === undefined) {
      throw new EachformConfigError(
        `${at}: pages.surface ${pages.surface} is not a page surface registered with navigation (register it first)`,
      );
    }
    if (typeof pages.href !== 'function') {
      throw new EachformConfigError(`${at}: pages.href must give a page's link from its slug`);
    }
  }
  const menu: RegisteredMenu = {
    entries,
    pages: pages === undefined ? undefined : { surface: pages.surface, href: pages.href },
    label,
    timeoutMs,
  };
  registerSlot(
    state,
    name,
    {
      version: options.version,
      description: options.description,
      context: MENU_CONTEXT,
      ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
    },
    () => ({ menu }),
  );
}

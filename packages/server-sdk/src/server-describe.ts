/**
 * `eachform.describe()`: what a server is wired to, without secrets, for `eachform doctor` and the
 * host's own health pages. Names and booleans only: no runtime URL, key, token or origin secret.
 */

import { STUDIO_ENV } from './server-handler.ts';
import type { ServerState } from './server-state.ts';

/** Result of `EachformServer.describe()`. */
export interface EachformDescription {
  readonly appId: string;
  readonly environment: string;
  /** Where `handler` is mounted (`/api/eachform`). */
  readonly basePath: string;
  /** Which option resolves the signed-in user. */
  readonly resolver: 'resolveUser' | 'resolveContext' | 'none';
  /** The slot route's allowed origins (public values: what browsers send as `Origin`). */
  readonly origins: readonly string[];
  /** Whether a runtime connection is configured (never its URL or key). */
  readonly runtime: boolean;
  readonly storage: boolean;
  readonly audit: boolean;
  readonly installationIndex: boolean;
  /** Guard fleet member names. */
  readonly guardFleet: readonly string[];
  readonly studio: {
    /** The `studio` option is set. */
    readonly enabled: boolean;
    /** The host passes its own relay (`studio.handlers`). */
    readonly custom: boolean;
    /** The built-in relay's environment variables are set (always true with a custom relay). */
    readonly environment: boolean;
  };
  /** Registered names by kind. */
  readonly registrations: {
    readonly slots: readonly string[];
    readonly resources: readonly string[];
    readonly actions: readonly string[];
    readonly hooks: readonly string[];
    readonly pageSurfaces: readonly string[];
    readonly components: readonly string[];
    /** The components regions offer as host blocks (ADR-0031): the host renders them itself. */
    readonly blocks: readonly string[];
    /** Host menus (ADR-0041): slots a tenant's profile arranges. */
    readonly menus: readonly string[];
    /** The page surfaces whose feature pages some menu lists. */
    readonly menuPages: readonly string[];
    /** Page surfaces registered with `navigation` (their pages belong in a menu). */
    readonly navigablePages: readonly string[];
    readonly permissions: readonly string[];
  };
}

const sorted = (names: Iterable<string>): string[] => [...names].toSorted();

export function describeServer(
  state: ServerState,
  env: Readonly<Record<string, string | undefined>> = process.env,
): EachformDescription {
  const { enabled, custom } = state.studio;
  return {
    appId: state.identity.appId,
    environment: state.identity.environment,
    basePath: state.basePath,
    resolver: state.resolver,
    origins: [...(state.slotRoute.allowedOrigins ?? [])],
    runtime: state.runtime !== undefined,
    storage: state.storage !== undefined,
    audit: state.onAudit !== undefined,
    installationIndex: state.installationIndex !== undefined,
    guardFleet: [...state.fleet.keys()],
    studio: {
      enabled,
      custom,
      environment: custom || (Boolean(env[STUDIO_ENV.url]) && Boolean(env[STUDIO_ENV.brokerToken])),
    },
    registrations: {
      slots: sorted(state.slots.keys()),
      resources: sorted(state.resources.keys()),
      actions: sorted(state.actions.keys()),
      hooks: sorted(state.hooks.keys()),
      pageSurfaces: sorted(state.pageSurfaces.keys()),
      components: sorted(state.components.keys()),
      blocks: sorted(
        new Set([...state.slots.values()].flatMap((slot) => slot.region?.blocks ?? [])),
      ),
      menus: sorted([...state.slots.values()].flatMap((slot) => (slot.menu ? [slot.name] : []))),
      menuPages: sorted(
        new Set([...state.slots.values()].flatMap((slot) => slot.menu?.pages?.surface ?? [])),
      ),
      navigablePages: sorted(
        [...state.pageSurfaces.values()].flatMap((surface) =>
          surface.navigation ? [surface.name] : [],
        ),
      ),
      permissions: sorted(state.permissions.keys()),
    },
  };
}

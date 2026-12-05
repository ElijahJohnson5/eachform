/**
 * SDK-internal: the state behind an `EachformServer` (held in its one private field) and the
 * dependency objects the guard, action, slot and page paths read from it. Not exported from
 * `@eachform/server`: the runtime secret and the registries stay unreachable from host code.
 */
import type { ActionDependencies, AuditSink } from './actions.ts';
import type { ContractSources } from './contract.ts';
import type { GuardDependencies } from './guard.ts';
import type { IdempotencyPort } from './idempotency.ts';
import type { InstallationIndexCache } from './installation-index.ts';
import type { EachformLogger } from './logger.ts';
import type { PageDependencies } from './page-route.ts';
import type {
  RegisteredAction,
  RegisteredComponent,
  RegisteredHook,
  RegisteredPageSurface,
  RegisteredResource,
  RegisteredSlot,
  RegistrationWarning,
} from './registry.ts';
import type { ResolvedRuntime } from './runtime-client.ts';
import { storageJournalPort } from './sequence-journal.ts';
import type { EachformServerOptions } from './server-options.ts';
import type { SlotHandlerDependencies, SlotRouteOptions } from './slot-handler.ts';
import type { StorageAdapter } from './storage/adapter.ts';
import type { StorageService } from './storage/feature-store.ts';
import type { SubmitAuditSink } from './submit-audit.ts';

/** The server's public identity fields, read live (the `EachformServer` itself). */
export interface ServerIdentity {
  readonly appId: string;
  readonly environment: string;
}

/**
 * Everything an `EachformServer` holds besides its public `appId` and `environment`. `THost`
 * only types `resolveContext` (as on the server's options); the internal paths read it as
 * `unknown`.
 */
export interface ServerState<THost = unknown> {
  readonly identity: ServerIdentity;
  readonly runtime: ResolvedRuntime | undefined;
  readonly resolveContext: EachformServerOptions<THost>['resolveContext'];
  readonly logger: Required<EachformLogger>;
  readonly strictSchemas: boolean;
  readonly slotRoute: SlotRouteOptions;
  readonly storage: StorageAdapter | undefined;
  readonly idempotency: IdempotencyPort | undefined;
  readonly onAudit: AuditSink | undefined;
  readonly onSubmitAudit: SubmitAuditSink | undefined;
  readonly permissions: Map<string, { readonly description: string }>;
  readonly roles: Map<string, { readonly description: string }>;
  readonly resources: Map<string, RegisteredResource>;
  readonly actions: Map<string, RegisteredAction>;
  readonly hooks: Map<string, RegisteredHook>;
  readonly slots: Map<string, RegisteredSlot>;
  readonly components: Map<string, RegisteredComponent>;
  readonly pageSurfaces: Map<string, RegisteredPageSurface>;
  readonly warnings: RegistrationWarning[];
  warnedNoRuntime: boolean;
  warnedActionsNotCallable: boolean;
  /** Rejected browser origins already explained in the log. */
  readonly rejectedOrigins: Set<string>;
  /** The construction-time connection warm-up while it runs. */
  warmUp: Promise<void> | undefined;
  /**
   * Feature storage service (tenant-scoped store over the adapter), when one is configured. Set
   * once, at the end of construction (after the components are registered).
   */
  storageService: StorageService | undefined;
  /** The signed installation index (outage bypass), when `installationIndex` is configured. */
  readonly installationIndex: InstallationIndexCache | undefined;
  /** The guard fleet (`guardFleet`), by member name; empty without one. */
  readonly fleet: ReadonlyMap<string, ResolvedRuntime>;
  /** Which option resolves the signed-in user (for `describe()`). */
  readonly resolver: 'resolveUser' | 'resolveContext' | 'none';
  /** Where `handler` is mounted. */
  readonly basePath: string;
  /** Whether the Studio relay is on (`studio`), and with the host's own relay. */
  readonly studio: { readonly enabled: boolean; readonly custom: boolean };
}

export function contractSources(state: ServerState): ContractSources {
  return {
    appId: state.identity.appId,
    environment: state.identity.environment,
    permissions: state.permissions,
    roles: state.roles,
    resources: state.resources,
    actions: state.actions,
    hooks: state.hooks,
    slots: state.slots,
    components: state.components,
    pageSurfaces: state.pageSurfaces,
  };
}

export function pageDependencies(state: ServerState): PageDependencies {
  return { ...slotDependencies(state), pageSurfaces: state.pageSurfaces };
}

export function guardDependencies(state: ServerState): GuardDependencies {
  return {
    appId: state.identity.appId,
    environment: state.identity.environment,
    runtime: state.runtime,
    hooks: state.hooks,
    logger: state.logger,
    pendingWarmUp: () => state.warmUp,
    installationIndex: state.installationIndex,
    fleet: state.fleet,
  };
}

export function actionDependencies(state: ServerState): ActionDependencies {
  return {
    appId: state.identity.appId,
    environment: state.identity.environment,
    actions: state.actions,
    logger: state.logger,
    onAudit: state.onAudit,
    idempotency: state.idempotency,
  };
}

export function slotDependencies(state: ServerState): SlotHandlerDependencies {
  return {
    appId: state.identity.appId,
    environment: state.identity.environment,
    runtime: state.runtime,
    resolveContext: state.resolveContext,
    slots: state.slots,
    resources: state.resources,
    actions: state.actions,
    storage: state.storageService,
    actionDependencies: actionDependencies(state),
    journal: state.storage
      ? storageJournalPort(state.storage, {
          appId: state.identity.appId,
          environment: state.identity.environment,
        })
      : undefined,
    onSubmitAudit: state.onSubmitAudit,
    logger: state.logger,
    options: state.slotRoute,
    pendingWarmUp: () => state.warmUp,
    rejectedOrigins: state.rejectedOrigins,
    ...(state.installationIndex
      ? {
          observeGeneration: (generation: number) => state.installationIndex?.observe(generation),
        }
      : {}),
  };
}

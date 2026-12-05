/**
 * SDK-internal: the `EachformServer` constructor's work. Validates the options (in this order,
 * with these messages), builds the server state, registers the components and starts the
 * background work (connection warm-up, installation index).
 */
import { checkDeclaredRoles } from './catalog-roles.ts';
import { EachformConfigError } from './errors.ts';
import { resolveGuardFleet } from './guard-fleet.ts';
import { storageIdempotencyPort } from './idempotency.ts';
import { InstallationIndexCache, resolveIndexOptions } from './installation-index.ts';
import { consoleLogger, safeLogger } from './logger.ts';
import { resolveRuntimeConfig, warmUpConnection } from './runtime-client.ts';
import type { ResolvedRuntime } from './runtime-client.ts';
import { DEFAULT_BASE_PATH, checkBasePath } from './server-handler.ts';
import type { EachformServerOptions } from './server-options.ts';
import { commitRegistration, registerComponent } from './server-registration.ts';
import { startInstallationIndex, startWarmUp } from './server-runtime.ts';
import type { ServerIdentity, ServerState } from './server-state.ts';
import { createStorage } from './server-validation.ts';
import { validateSlotRouteOptions } from './slot-handler.ts';
import type { SlotRouteOptions } from './slot-handler.ts';

/**
 * Validates `options` and builds the state of the server whose `appId` and `environment`
 * `identity` carries.
 *
 * @throws {EachformConfigError} for invalid options
 */
export function createServerState<THost>(
  identity: ServerIdentity,
  options: EachformServerOptions<THost>,
): ServerState<THost> {
  const logger = safeLogger(options.logger ?? consoleLogger);
  const strictSchemas = options.strictSchemas ?? false;
  try {
    validateSlotRouteOptions(options.slotRoute ?? {});
  } catch (error) {
    throw new EachformConfigError(error instanceof Error ? error.message : 'invalid slotRoute');
  }
  const allowedOrigins = options.slotRoute?.allowedOrigins;
  const slotRoute: SlotRouteOptions = {
    ...options.slotRoute,
    ...(allowedOrigins ? { allowedOrigins: [...allowedOrigins] } : {}),
  };
  const resolveContext = options.resolveContext;
  let basePath: string;
  try {
    basePath = checkBasePath(options.basePath ?? DEFAULT_BASE_PATH);
  } catch (error) {
    throw new EachformConfigError(error instanceof Error ? error.message : 'invalid basePath');
  }
  if (
    options.studio !== undefined &&
    (typeof options.studio !== 'object' || options.studio === null)
  ) {
    throw new EachformConfigError(
      'studio must be an object ({ canPublish?, authoring?, handlers? })',
    );
  }
  if (options.onAudit !== undefined && typeof options.onAudit !== 'function') {
    throw new EachformConfigError('onAudit must be a function');
  }
  const onAudit = options.onAudit;
  if (options.onSubmitAudit !== undefined && typeof options.onSubmitAudit !== 'function') {
    throw new EachformConfigError('onSubmitAudit must be a function');
  }
  const onSubmitAudit = options.onSubmitAudit;
  const storage = options.storage;
  if (
    storage !== undefined &&
    (typeof storage !== 'object' ||
      storage === null ||
      typeof storage.get !== 'function' ||
      typeof storage.commit !== 'function' ||
      typeof storage.scan !== 'function')
  ) {
    throw new EachformConfigError('storage must be a storage adapter ({ get, commit, scan })');
  }
  const quota = options.maxActionResultsPerTenant;
  if (
    quota !== undefined &&
    (typeof quota !== 'number' || !Number.isSafeInteger(quota) || quota < 1 || quota > 10_000_000)
  ) {
    throw new EachformConfigError(
      'maxActionResultsPerTenant must be an integer from 1 to 10000000',
    );
  }
  const idempotency = storage
    ? storageIdempotencyPort(
        storage,
        { appId: identity.appId, environment: identity.environment },
        quota === undefined ? {} : { maxEntriesPerTenant: quota },
      )
    : undefined;
  if (options.resolveContext !== undefined && typeof options.resolveContext !== 'function') {
    throw new EachformConfigError('resolveContext must be a function');
  }
  if (
    options.resolveContext !== undefined &&
    allowedOrigins === undefined &&
    options.slotRoute?.trustHostHeader !== true
  ) {
    logger.warn('eachform.slot.origins_not_configured', {
      detail:
        'slotRoute.allowedOrigins is not set: the slot route refuses every browser request that carries an Origin',
    });
  }
  let runtime: ResolvedRuntime | undefined;
  try {
    runtime = options.runtime ? resolveRuntimeConfig(options.runtime) : undefined;
  } catch (error) {
    throw new EachformConfigError(
      error instanceof Error ? error.message : 'invalid runtime config',
    );
  }
  const fleet = resolveGuardFleet(options.guardFleet);
  const indexOptions =
    options.installationIndex === undefined
      ? undefined
      : resolveIndexOptions(options.installationIndex);
  // Without a runtime every guard fails closed anyway (a build, a contract export).
  const installationIndex =
    indexOptions && runtime
      ? new InstallationIndexCache({
          appId: identity.appId,
          environment: identity.environment,
          runtime,
          logger,
          options: indexOptions,
        })
      : undefined;
  const state: ServerState<THost> = {
    identity,
    runtime,
    resolveContext,
    logger,
    strictSchemas,
    slotRoute,
    storage,
    idempotency,
    onAudit,
    onSubmitAudit,
    permissions: new Map(),
    roles: checkDeclaredRoles(options.roles),
    resources: new Map(),
    actions: new Map(),
    hooks: new Map(),
    slots: new Map(),
    components: new Map(),
    pageSurfaces: new Map(),
    warnings: [],
    warnedNoRuntime: false,
    warnedActionsNotCallable: false,
    rejectedOrigins: new Set(),
    warmUp: undefined,
    storageService: undefined,
    installationIndex,
    fleet,
    resolver:
      options.resolveUser !== undefined
        ? 'resolveUser'
        : options.resolveContext !== undefined
          ? 'resolveContext'
          : 'none',
    basePath,
    studio: {
      enabled: options.studio !== undefined,
      custom: options.studio?.handlers !== undefined,
    },
  };
  for (const [name, permission] of Object.entries(options.permissions ?? {})) {
    state.permissions.set(name, { description: permission.description });
  }
  // Validate app id, environment and the permission catalog now, not at first export.
  commitRegistration(
    state,
    'createEachformServer',
    () => undefined,
    () => undefined,
  );
  for (const [name, component] of Object.entries(options.components ?? {})) {
    registerComponent(state, name, component);
  }
  state.storageService = createStorage(
    options.storage,
    identity.appId,
    identity.environment,
    logger,
  );
  if (runtime?.warmUp) startWarmUp(state, runtime);
  // Fleet members' connections too (fire and forget: a cold member fails closed, never open).
  for (const member of fleet.values()) if (member.warmUp) void warmUpConnection(member);
  if (installationIndex) startInstallationIndex(state, installationIndex);
  return state;
}

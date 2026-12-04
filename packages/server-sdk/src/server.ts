import { DOCUMENTS, ProtocolError, parseDocument, validateValue } from '@eachform/protocol';
import type { RuntimeHealth } from '@eachform/protocol';

import { DEFAULT_ACTION_TIMEOUT_MS, MAX_ACTION_TIMEOUT_MS, invokeAction } from './actions.ts';
import type { ActionDependencies, AuditSink } from './actions.ts';
import {
  checkCatalogFile,
  checkCatalogOptions,
  exportCatalog,
  writeCatalogFile,
} from './catalog.ts';
import type { CatalogCheck, ExportedCatalog } from './catalog.ts';
import { deadlineClock } from './clock.ts';
import { newTraceId } from './context.ts';
import type { ResolvedContext, TrustedContext } from './context.ts';
import { buildBundle, checkContractFile, exportBundle, writeContractFile } from './contract.ts';
import type {
  ContractCheck,
  ContractSources,
  ExportedContract,
  WriteContractOptions,
} from './contract.ts';
import { EachformConfigError, GuardDeniedError, GuardUnavailableError } from './errors.ts';
import type { AllowedDecision, GuardDecision } from './errors.ts';
import { evaluateGuard, warmUpGuardValidators } from './guard.ts';
import type { GuardCallOptions, GuardDependencies } from './guard.ts';
import { storageIdempotencyPort } from './idempotency.ts';
import type { IdempotencyPort } from './idempotency.ts';
import { InstallationIndexCache, resolveIndexOptions } from './installation-index.ts';
import type {
  IndexRefreshResult,
  InstallationIndexOptions,
  InstallationIndexStatus,
} from './installation-index.ts';
import { consoleLogger, safeLogger } from './logger.ts';
import type { EachformLogger } from './logger.ts';
import { handlePageRequest, listNavigation, resolvePage } from './page-route.ts';
import type {
  ListNavigationOptions,
  NavigationItem,
  PageDependencies,
  PageResult,
  ResolvePageOptions,
} from './page-route.ts';
import { handlePageSubmitRequest } from './page-submit.ts';
import type {
  AccessClassOptions,
  ActionCallArgs,
  ActionOptions,
  ActionRunArgs,
  ComponentOptions,
  HookOptions,
  PageSurfaceOptions,
  RecordOperation,
  RegisteredAccessClass,
  RegisteredAction,
  RegisteredComponent,
  RegisteredHook,
  RegisteredPageSurface,
  RegisteredResource,
  RegisteredSlot,
  RegistrationWarning,
  ResolveArgs,
  ResourceCallArgs,
  ResourceOptions,
  SlotOptions,
  SlotRecordOptions,
} from './registry.ts';
import { callRuntime, resolveRuntimeConfig, warmUpConnection } from './runtime-client.ts';
import type { ResolvedRuntime, RuntimeCallFailureKind, RuntimeConfig } from './runtime-client.ts';
import { SchemaError, compileSchema } from './schema.ts';
import type { CompiledSchema, InferValue, SchemaSource } from './schema.ts';
import { storageJournalPort } from './sequence-journal.ts';
import {
  handleSlotRequest,
  validateSlotRouteOptions,
  warmUpSlotValidators,
} from './slot-handler.ts';
import type { SlotHandlerDependencies, SlotRouteOptions } from './slot-handler.ts';
import type { StorageAdapter } from './storage/adapter.ts';
import { StorageService } from './storage/feature-store.ts';
import { PATTERNS } from './storage/keys.ts';
import type { SubmitAuditSink } from './submit-audit.ts';
import { handleSubmitRequest } from './submit-handler.ts';
import type { SchemaDirection } from './zod.ts';

/** Options of {@link createEachformServer}. */
export interface EachformServerOptions<THost = undefined> {
  /** Application id (`opaqueId`). */
  readonly appId: string;
  /** Environment name, e.g. `development` or `production`. */
  readonly environment: string;
  /**
   * Runtime connection. Optional so that scripts which only export the contract need no
   * credentials; without it every guard is `unavailable` / `not_configured` (fail closed).
   */
  readonly runtime?: RuntimeConfig | undefined;
  /**
   * Derives tenant and actor from the host's verified session for browser requests (the slot
   * route). Return `null`/`undefined` when there is no authenticated session. Never read tenant
   * or actor from the request body, query string or any other browser-controlled value.
   */
  readonly resolveContext?: (
    request: Request,
  ) =>
    | Promise<ResolvedContext<THost> | null | undefined>
    | ResolvedContext<THost>
    | null
    | undefined;
  /** Permission catalog: scopes features can be granted, with plain-text descriptions. */
  readonly permissions?: Readonly<Record<string, { readonly description: string }>>;
  /** Host UI component catalog (spec §5.5). */
  readonly components?: Readonly<Record<string, ComponentOptions>>;
  /** Structured logger. Default: JSON lines on stderr for warnings and errors. */
  readonly logger?: EachformLogger;
  /** Turn schema conversion warnings into registration errors. Default `false`. */
  readonly strictSchemas?: boolean;
  /** Same-origin slot route settings. */
  readonly slotRoute?: SlotRouteOptions;
  /**
   * Feature storage adapter (ADR-0011): records for panels and forms, and the stored results
   * that make actions idempotent. Without it, record sources drop their panel and every action
   * call fails closed (`action_unavailable`).
   */
  readonly storage?: StorageAdapter | undefined;
  /**
   * Receives one audit event per action call (succeeded, replayed, denied, failed, ...): actor,
   * action, scope, input digest, outcome, trace id; never raw input. Write it to your own audit
   * log. Required for actions: without it every action call fails closed. A throw is logged
   * (`eachform.action.audit_failed`) and does not undo the call.
   */
  readonly onAudit?: AuditSink | undefined;
  /**
   * Receives one protocol `submit-audit-event` per feature record the submit route writes
   * (`written`, or `replayed` for a transport retry of the same attempt) and per submit it
   * refuses after the user was identified (`refused` with the problem `code`: the panel does not
   * render for them, a write `records.authorize` refused, invalid values, a version conflict, ...):
   * tenant, actor, slot, feature, panel, form or button, record (collection, id, version), key,
   * trace id; never values. Action calls go to `onAudit`. A throw is logged
   * (`eachform.submit.audit_failed`) and does not change the answer. Optional: without it, record
   * writes and refusals are only logged (with tenant and actor ids).
   */
  readonly onSubmitAudit?: SubmitAuditSink | undefined;
  /**
   * Most stored action results (idempotency entries, kept 24 h) one tenant may hold, 1 to
   * 10 000 000. A call with a new key beyond it is refused (`action_quota_exceeded`, 429) after
   * a sweep of the tenant's expired entries could not make room. Default 100 000.
   */
  readonly maxActionResultsPerTenant?: number | undefined;
  /**
   * Opt-in runtime-outage bypass (ADR-0008): the control plane's trust root and this
   * environment's id. The SDK then fetches the runtime's signed installation index, keeps the
   * newest valid one in memory, and during a runtime outage lets a guarded operation proceed for
   * a tenant the index proves has no guard on the hook. Without it every outage fails closed.
   * `installationIndexFromEnv()` reads `EACHFORM_TRUST_ROOT` and `EACHFORM_ENVIRONMENT_ID`.
   * Ignored without `runtime`.
   */
  readonly installationIndex?: InstallationIndexOptions | undefined;
}

/** Result of {@link EachformServer.sweepActionResults}. */
export interface SweepActionResultsReport {
  /** Expired entries deleted. */
  readonly deleted: number;
  /** Entries looked at. */
  readonly scanned: number;
  /** `true` when the sweep went through all of the tenant's entries. */
  readonly complete: boolean;
}

/** Options of {@link ActionHandle.invoke}: a call from host code instead of a panel. */
export interface ActionInvokeOptions<THost = undefined> {
  /** Tenant and actor from your verified session. */
  readonly context: TrustedContext;
  /** Your own user object, passed to `authorize` and `run` as `host`. */
  readonly host?: THost;
  /**
   * Idempotency key: 32 lower-case hex characters (protocol `idempotencyKey`, as the submit route
   * uses), one per logical operation, e.g. `randomBytes(16).toString('hex')` stored with it.
   */
  readonly idempotencyKey: string;
  /** W3C trace id to log under; default a fresh one. */
  readonly traceId?: string;
}

/** A registered action with a typed helper for host-side calls. */
export interface ActionHandle<I, O, THost = undefined> {
  readonly name: string;
  readonly version: string;
  /**
   * Runs the full action path (input schema, `authorize`, idempotency, `run`, output schema,
   * audit) from host code.
   *
   * @throws {ActionError} when the call is refused or fails
   */
  invoke(input: I, options: ActionInvokeOptions<THost>): Promise<O>;
}

/** A registered guard hook with typed helpers. */
export interface GuardHook<I> {
  readonly name: string;
  readonly version: string;
  /** {@link EachformServer.evaluateGuard} for this hook. */
  evaluate(input: I, options: GuardCallOptions): Promise<GuardDecision>;
  /** {@link EachformServer.assertAllowed} for this hook. */
  assertAllowed(input: I, options: GuardCallOptions): Promise<AllowedDecision>;
}

/** The runtime's installation state as health reports it (Phase 3). */
export type RuntimeState = 'active' | 'expired' | 'unknown';

/** Result of {@link EachformServer.runtimeHealth}. Never contains credentials. */
export type RuntimeHealthReport =
  | {
      readonly reachable: true;
      /** `status: ok`, protocol 1, a known installation state, and `state` not `expired`. */
      readonly healthy: boolean;
      readonly health: RuntimeHealth;
      /**
       * `local` (`eachform.local.json`) or `managed` (signed snapshots from the control plane);
       * `undefined` for a runtime that does not report it (Phase 1/2).
       */
      readonly mode: 'local' | 'managed' | undefined;
      /**
       * `active`, `expired` (the snapshot's lease ended: guards answer `snapshot_expired`) or
       * `unknown` (no valid snapshot: `state_unknown`). Both of the latter block every guarded
       * operation. A runtime that does not report `state` is `active` when its installation state
       * is known.
       */
      readonly state: RuntimeState;
      /** Active generation, or `null` when the state is unknown. */
      readonly generation: number | null;
      /** The active snapshot's lease end (`utcSeconds`), when the runtime reports it. */
      readonly notAfter: string | null;
      readonly latencyMs: number;
      /** The cached installation index, with `installationIndex` configured. */
      readonly installationIndex?: InstallationIndexStatus;
    }
  | {
      readonly reachable: false;
      readonly healthy: false;
      readonly reason: RuntimeCallFailureKind | 'invalid_response' | 'not_configured';
      readonly detail: string;
      readonly latencyMs: number;
      readonly installationIndex?: InstallationIndexStatus;
    };

/** Reads a server's storage service; assigned in the class's static block (declared first: TDZ). */
let storageOf: (server: EachformServer<never>) => StorageService | undefined;
const DEFAULT_HEALTH_TIMEOUT_MS = 1000;
/** Host error codes for guard errors (`hook(name, { errorCodes })`). */
const ERROR_CODE = /^[a-z][a-z0-9_.]{0,63}$/;

/**
 * The host's server-side Eachform integration: contract registration and export, guard
 * evaluation and the same-origin slot route. Create it with {@link createEachformServer}, once
 * per process, in a server-only module.
 */
export class EachformServer<THost = undefined> {
  readonly appId: string;
  readonly environment: string;

  // Private fields: invisible to JSON.stringify, util.inspect and enumeration, so the secret
  // cannot leak through logging the server object.
  readonly #runtime: ResolvedRuntime | undefined;
  readonly #resolveContext: EachformServerOptions<THost>['resolveContext'];
  readonly #logger: Required<EachformLogger>;
  readonly #strictSchemas: boolean;
  readonly #slotRoute: SlotRouteOptions;
  readonly #storage: StorageAdapter | undefined;
  readonly #idempotency: IdempotencyPort | undefined;
  readonly #onAudit: AuditSink | undefined;
  readonly #onSubmitAudit: SubmitAuditSink | undefined;
  readonly #permissions = new Map<string, { readonly description: string }>();
  readonly #resources = new Map<string, RegisteredResource>();
  readonly #actions = new Map<string, RegisteredAction>();
  readonly #hooks = new Map<string, RegisteredHook>();
  readonly #slots = new Map<string, RegisteredSlot>();
  readonly #components = new Map<string, RegisteredComponent>();
  readonly #pageSurfaces = new Map<string, RegisteredPageSurface>();
  readonly #warnings: RegistrationWarning[] = [];
  #warnedNoRuntime = false;
  #warnedActionsNotCallable = false;
  /** Rejected browser origins already explained in the log. */
  readonly #rejectedOrigins = new Set<string>();
  /** The construction-time connection warm-up while it runs. */
  #warmUp: Promise<void> | undefined;
  /** Feature storage service (tenant-scoped store over the adapter), when one is configured. */
  readonly #storageService: StorageService | undefined;
  /** The signed installation index (outage bypass), when `installationIndex` is configured. */
  readonly #installationIndex: InstallationIndexCache | undefined;

  static {
    storageOf = (server) => server.#storageService;
  }

  constructor(options: EachformServerOptions<THost>) {
    this.appId = options.appId;
    this.environment = options.environment;
    this.#logger = safeLogger(options.logger ?? consoleLogger);
    this.#strictSchemas = options.strictSchemas ?? false;
    try {
      validateSlotRouteOptions(options.slotRoute ?? {});
    } catch (error) {
      throw new EachformConfigError(error instanceof Error ? error.message : 'invalid slotRoute');
    }
    const allowedOrigins = options.slotRoute?.allowedOrigins;
    this.#slotRoute = {
      ...options.slotRoute,
      ...(allowedOrigins ? { allowedOrigins: [...allowedOrigins] } : {}),
    };
    this.#resolveContext = options.resolveContext;
    if (options.onAudit !== undefined && typeof options.onAudit !== 'function') {
      throw new EachformConfigError('onAudit must be a function');
    }
    this.#onAudit = options.onAudit;
    if (options.onSubmitAudit !== undefined && typeof options.onSubmitAudit !== 'function') {
      throw new EachformConfigError('onSubmitAudit must be a function');
    }
    this.#onSubmitAudit = options.onSubmitAudit;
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
    this.#storage = storage;
    const quota = options.maxActionResultsPerTenant;
    if (
      quota !== undefined &&
      (typeof quota !== 'number' || !Number.isSafeInteger(quota) || quota < 1 || quota > 10_000_000)
    ) {
      throw new EachformConfigError(
        'maxActionResultsPerTenant must be an integer from 1 to 10000000',
      );
    }
    this.#idempotency = storage
      ? storageIdempotencyPort(
          storage,
          { appId: this.appId, environment: this.environment },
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
      this.#logger.warn('eachform.slot.origins_not_configured', {
        detail:
          'slotRoute.allowedOrigins is not set: the slot route refuses every browser request that carries an Origin',
      });
    }
    try {
      this.#runtime = options.runtime ? resolveRuntimeConfig(options.runtime) : undefined;
    } catch (error) {
      throw new EachformConfigError(
        error instanceof Error ? error.message : 'invalid runtime config',
      );
    }
    const indexOptions =
      options.installationIndex === undefined
        ? undefined
        : resolveIndexOptions(options.installationIndex);
    // Without a runtime every guard fails closed anyway (a build, a contract export).
    this.#installationIndex =
      indexOptions && this.#runtime
        ? new InstallationIndexCache({
            appId: this.appId,
            environment: this.environment,
            runtime: this.#runtime,
            logger: this.#logger,
            options: indexOptions,
          })
        : undefined;
    for (const [name, permission] of Object.entries(options.permissions ?? {})) {
      this.#permissions.set(name, { description: permission.description });
    }
    // Validate app id, environment and the permission catalog now, not at first export.
    this.#commit(
      'createEachformServer',
      () => undefined,
      () => undefined,
    );
    for (const [name, component] of Object.entries(options.components ?? {})) {
      this.#registerComponent(name, component);
    }
    this.#storageService = createStorage(
      options.storage,
      this.appId,
      this.environment,
      this.#logger,
    );
    if (this.#runtime?.warmUp) this.#startWarmUp(this.#runtime);
    if (this.#installationIndex) this.#startInstallationIndex(this.#installationIndex);
  }

  /** First index fetch once the warm-up connected (never blocks construction), then the timer. */
  #startInstallationIndex(index: InstallationIndexCache): void {
    const warmUp = this.#warmUp;
    void (async () => {
      if (warmUp) await warmUp;
      await index.refresh();
    })();
    index.startTimer();
  }

  /**
   * Loads the HTTP client and opens a keep-alive connection to the runtime in the background, so
   * the first guard of a fresh process does not fail closed on one-time setup (F1). Guards and
   * slot requests that arrive while it runs wait for it (bounded) before their deadline starts.
   */
  #startWarmUp(runtime: ResolvedRuntime): void {
    // warmUpConnection starts its request synchronously: the HTTP client loads right here.
    const probe = warmUpConnection(runtime);
    const warmUp = (async () => {
      const result = await probe;
      const fields = { latencyMs: result.latencyMs, detail: result.detail };
      if (result.connected) this.#logger.debug('eachform.runtime.connected', fields);
      else this.#logger.warn('eachform.runtime.unreachable_at_startup', fields);
    })()
      .catch(() => undefined)
      .finally(() => {
        this.#warmUp = undefined;
      });
    this.#warmUp = warmUp;
  }

  /**
   * Registers a read-only resource that features can request data from. `authorize` is required
   * and runs first; it can hand what it loaded to `resolve` with `authorized(value)`.
   */
  resource<I extends SchemaSource, O extends SchemaSource, A = undefined>(
    name: string,
    options: ResourceOptions<I, O, THost, A>,
  ): void {
    const label = `resource ${name}`;
    this.#assertNew(this.#resources, name, label);
    if (typeof options.authorize !== 'function' || typeof options.resolve !== 'function') {
      throw new EachformConfigError(`${label}: authorize and resolve must be functions`);
    }
    const input = this.#schema(options.input, 'input', 'resource', name, 'input');
    const output = this.#schema(options.output, 'output', 'resource', name, 'output');
    const record: RegisteredResource = {
      name,
      version: options.version,
      description: options.description,
      input: input.compiled,
      output: output.compiled,
      permissions: [...(options.permissions ?? [])],
      // The SDK validates `input` against the input schema before calling either function (what
      // the InferValue<I> parameter type promises), passes the `host` that `resolveContext`
      // (typed THost) returned, and passes `authorized` only from a grant `authorize` returned.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
      authorize: options.authorize as (args: ResourceCallArgs<unknown, unknown>) => unknown,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
      resolve: options.resolve as (args: ResolveArgs<unknown, unknown, unknown>) => unknown,
      catalog: checkCatalogOptions(label, options.catalog),
    };
    this.#commit(
      label,
      () => this.#resources.set(name, record),
      () => this.#resources.delete(name),
      [...input.warnings, ...output.warnings],
    );
  }

  /**
   * Registers a host action: a typed operation a user triggers from a feature panel (a form's
   * `thenAction` or a `button`, in slots that allowlist it) or that host code calls with
   * `invoke`. `authorize` is required and runs first; each call is idempotent per tenant and
   * key (the result is stored for 24 h through `storage`) and audited through `onAudit`.
   */
  action<I extends SchemaSource, O extends SchemaSource, A = undefined>(
    name: string,
    options: ActionOptions<I, O, THost, A>,
  ): ActionHandle<InferValue<I>, InferValue<O>, THost> {
    const label = `action ${name}`;
    this.#assertNew(this.#actions, name, label);
    if (typeof options.authorize !== 'function' || typeof options.run !== 'function') {
      throw new EachformConfigError(`${label}: authorize and run must be functions`);
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_ACTION_TIMEOUT_MS) {
      throw new EachformConfigError(
        `${label}: timeoutMs must be an integer from 1 to ${MAX_ACTION_TIMEOUT_MS}`,
      );
    }
    const input = this.#schema(options.input, 'input', 'action', name, 'input');
    const output = this.#schema(options.output, 'output', 'action', name, 'output');
    const record: RegisteredAction = {
      name,
      version: options.version,
      description: options.description,
      input: input.compiled,
      output: output.compiled,
      permissions: [...(options.permissions ?? [])],
      // The SDK validates `input` against the input schema before calling either function, passes
      // the `host` that `resolveContext` (typed THost) returned, and passes `authorized` only
      // from a grant `authorize` returned (as for resources).
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
      authorize: options.authorize as (args: ActionCallArgs<unknown, unknown>) => unknown,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
      run: options.run as (args: ActionRunArgs<unknown, unknown, unknown>) => unknown,
      timeoutMs,
      catalog: checkCatalogOptions(label, options.catalog),
    };
    this.#commit(
      label,
      () => this.#actions.set(name, record),
      () => this.#actions.delete(name),
      [...input.warnings, ...output.warnings],
    );
    if ((!this.#onAudit || !this.#storage) && !this.#warnedActionsNotCallable) {
      this.#warnedActionsNotCallable = true;
      this.#logger.warn('eachform.action.not_callable', {
        action: name,
        detail: `createEachformServer({ ${this.#onAudit ? 'storage' : 'onAudit'} }) is not configured: every call of this action fails closed`,
      });
    }
    return {
      name,
      version: options.version,
      invoke: async (value, invokeOptions) => {
        const result = await invokeAction(this.#actionDependencies(), name, value, {
          context: invokeOptions.context,
          host: invokeOptions.host,
          idempotencyKey: invokeOptions.idempotencyKey,
          traceId: invokeOptions.traceId ?? newTraceId(),
        });
        // Validated against the output schema (what InferValue<O> promises).
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
        return result as InferValue<O>;
      },
    };
  }

  /**
   * Registers a guard hook. v1 hooks are pure guards: `mode: 'guard'`, `failurePolicy: 'deny'`,
   * `deadlineMs` 1–100. The output is always the protocol `guard-result`, so there is no
   * `output` option.
   */
  hook<I extends SchemaSource>(name: string, options: HookOptions<I>): GuardHook<InferValue<I>> {
    const label = `hook ${name}`;
    this.#assertNew(this.#hooks, name, label);
    const input = this.#schema(options.input, 'output', 'hook', name, 'input');
    // Checked here (the bundle schema checks them too) so misuse fails with a precise message.
    if ((options.mode as string) !== 'guard') {
      throw new EachformConfigError(`${label}: mode must be 'guard'`);
    }
    if ((options.failurePolicy as string) !== 'deny') {
      throw new EachformConfigError(`${label}: failurePolicy must be 'deny'`);
    }
    if (
      !Number.isInteger(options.deadlineMs) ||
      options.deadlineMs < 1 ||
      options.deadlineMs > 100
    ) {
      throw new EachformConfigError(`${label}: deadlineMs must be an integer from 1 to 100`);
    }
    const errorCodes = {
      denied: options.errorCodes?.denied ?? 'guard_denied',
      unavailable: options.errorCodes?.unavailable ?? 'guard_unavailable',
    };
    for (const code of Object.values(errorCodes)) {
      if (typeof code !== 'string' || !ERROR_CODE.test(code)) {
        throw new EachformConfigError(`${label}: errorCodes must match ${ERROR_CODE.source}`);
      }
    }
    const record: RegisteredHook = {
      name,
      version: options.version,
      description: options.description,
      input: input.compiled,
      deadlineMs: options.deadlineMs,
      errorCodes,
      catalog: checkCatalogOptions(label, options.catalog),
    };
    this.#commit(
      label,
      () => this.#hooks.set(name, record),
      () => this.#hooks.delete(name),
      input.warnings,
    );
    warmUpGuardValidators();
    return {
      name,
      version: options.version,
      evaluate: (value, callOptions) => this.evaluateGuard(name, value, callOptions),
      assertAllowed: (value, callOptions) => this.assertAllowed(name, value, callOptions),
    };
  }

  /**
   * Registers a UI slot (a named place in the host UI with a typed context hint). Panels that
   * read or save feature records render only with `records` (a host authorization per record
   * access); see {@link SlotOptions.records}.
   */
  slot<C extends SchemaSource>(name: string, options: SlotOptions<C, THost>): void {
    const label = `slot ${name}`;
    this.#assertNew(this.#slots, name, label);
    const context = this.#schema(options.context, 'input', 'slot', name, 'context');
    const permissions = [...(options.permissions ?? [])];
    const resources = this.#slotAllowlist(
      label,
      'resource',
      options.resources,
      this.#resources,
      permissions,
    );
    const actions = this.#slotAllowlist(
      label,
      'action',
      options.actions,
      this.#actions,
      permissions,
    );
    // THost only types the host's own hook; the SDK passes the host object through untouched.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
    const records = slotRecords(label, options.records as SlotRecordOptions<unknown> | undefined);
    const record: RegisteredSlot = {
      name,
      version: options.version,
      description: options.description,
      context: context.compiled,
      permissions,
      resources,
      actions,
      records,
      catalog: checkCatalogOptions(label, options.catalog),
    };
    this.#commit(
      label,
      () => this.#slots.set(name, record),
      () => this.#slots.delete(name),
      context.warnings,
    );
    warmUpSlotValidators();
  }

  /**
   * Registers a page surface: a host-owned namespace where installed features place pages (e.g.
   * `/custom/<slug>`), optionally listed in a navigation placement. Register it once; pages and
   * navigation entries then come from installations, with no host code per feature. `authorize`
   * is required (deny by default) and runs independently for each navigation entry and each
   * page render. Page panels go through the slot panel checks with this surface's `resources`
   * and `records`.
   */
  pageSurface<C extends SchemaSource>(name: string, options: PageSurfaceOptions<C, THost>): void {
    const label = `page surface ${name}`;
    this.#assertNew(this.#pageSurfaces, name, label);
    if (typeof options.authorize !== 'function') {
      throw new EachformConfigError(`${label}: authorize must be a function (deny by default)`);
    }
    const navigation = options.navigation;
    if (
      navigation !== undefined &&
      (typeof navigation !== 'object' ||
        navigation === null ||
        typeof navigation.placement !== 'string' ||
        !/^[a-z][A-Za-z0-9]*$/.test(navigation.placement) ||
        typeof navigation.description !== 'string')
    ) {
      throw new EachformConfigError(
        `${label}: navigation must be { placement: 'main', description: '...' }`,
      );
    }
    const context = this.#schema(options.context, 'input', 'pageSurface', name, 'context');
    const permissions = [...(options.permissions ?? [])];
    const resources = this.#slotAllowlist(
      label,
      'resource',
      options.resources,
      this.#resources,
      permissions,
    );
    // Granted per installation, so not bound to the surface's own permissions (ADR-0018).
    const actions = this.#slotAllowlist(label, 'action', options.actions, this.#actions, null);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as for slots
    const records = slotRecords(label, options.records as SlotRecordOptions<unknown> | undefined);
    const slot: RegisteredSlot = {
      name,
      version: options.version,
      description: options.description,
      context: context.compiled,
      permissions,
      resources,
      actions,
      records,
    };
    const contextFields = contextProperties(context.compiled.json);
    const recordContext = options.recordContext;
    if (recordContext !== undefined && !contextFields.has(recordContext)) {
      throw new EachformConfigError(
        `${label}: recordContext ${recordContext} is not a property of the context schema`,
      );
    }
    const accessClasses = registerAccessClasses(
      label,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as for records
      options.accessClasses as Readonly<Record<string, AccessClassOptions<unknown>>> | undefined,
      contextFields,
    );
    const record: RegisteredPageSurface = {
      name,
      version: options.version,
      description: options.description,
      context: context.compiled,
      permissions,
      recordContext,
      accessClasses,
      slot,
      navigation: navigation
        ? { placement: navigation.placement, description: navigation.description }
        : undefined,
      // The SDK passes the `host` that `resolveContext` (typed THost) returned.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
      authorize: options.authorize as RegisteredPageSurface['authorize'],
      catalog: checkCatalogOptions(label, options.catalog),
    };
    this.#commit(
      label,
      () => this.#pageSurfaces.set(name, record),
      () => this.#pageSurfaces.delete(name),
      context.warnings,
    );
    warmUpSlotValidators();
  }

  /**
   * One page by slug for the signed-in actor, for a server-rendered route (e.g. Next.js
   * `app/custom/[slug]/page.tsx`). Pass what `resolveContext` would return for the request.
   * `not_found` covers no such page, a page this actor may not open and a page whose data could
   * not be served; render the host's ordinary 404 for it.
   */
  resolvePage(context: unknown, options: ResolvePageOptions): Promise<PageResult> {
    this.#warnIfNoRuntime();
    if (context === null || context === undefined) {
      return Promise.resolve({ status: 'not_found' });
    }
    return resolvePage(this.#pageDependencies(), context, options);
  }

  /**
   * The navigation entries the signed-in actor may see (each authorized with `navigate`), for
   * the host's layout. Never throws for runtime or host failures: an outage lists nothing.
   */
  listNavigation(context: unknown, options?: ListNavigationOptions): Promise<NavigationItem[]> {
    this.#warnIfNoRuntime();
    if (context === null || context === undefined) return Promise.resolve([]);
    return listNavigation(this.#pageDependencies(), context, options);
  }

  /**
   * The route context for a page of `surface` from URL query parameters (e.g. Next.js
   * `searchParams`): only the top-level properties of the surface's context schema, only single
   * string values; everything else is dropped. A hint, never a credential: `resolvePage`
   * validates it against the schema and the resources and access classes re-authorize what it
   * names. An unregistered surface gives `{}`.
   */
  pageContextFrom(
    surface: string,
    query: URLSearchParams | Readonly<Record<string, string | readonly string[] | undefined>>,
  ): Record<string, string> {
    const registered = this.#pageSurfaces.get(surface);
    if (!registered) return {};
    const context: Record<string, string> = {};
    for (const field of contextProperties(registered.context.json)) {
      const values =
        query instanceof URLSearchParams ? query.getAll(field) : [query[field] ?? []].flat();
      const [value, ...more] = values;
      if (typeof value === 'string' && more.length === 0) context[field] = value;
    }
    return context;
  }

  /**
   * Same-origin page route for client-side page loads: POST `{ surface, slug, pageContext }`.
   * Same protections as the slot route; answers `page-response` or a uniform 404
   * `{ "error": "not_found" }`.
   */
  handlePageRequest(request: Request): Promise<Response> {
    this.#warnIfNoRuntime();
    return handlePageRequest(this.#pageDependencies(), request);
  }

  /**
   * Exports the Capability Catalog for the current contract (ADR-0015): what feature authoring
   * may use, with diagnostics for everything left out. Never contains resolvers or secrets.
   */
  exportCatalog(): ExportedCatalog {
    return exportCatalog(this.#sources(), this.exportContract());
  }

  /** Exports the catalog and writes it to `filePath` (pretty JSON, canonical member order). */
  async writeCatalog(filePath: string): Promise<ExportedCatalog> {
    const catalog = this.exportCatalog();
    await writeCatalogFile(catalog, filePath);
    return catalog;
  }

  /** Checks a committed catalog file against the registrations (a CI drift check). */
  checkCatalog(filePath: string): Promise<CatalogCheck> {
    return checkCatalogFile(this.exportCatalog(), filePath);
  }

  /** Schema conversion warnings collected so far (Zod refinements, transforms, ...). */
  schemaWarnings(): readonly RegistrationWarning[] {
    return [...this.#warnings];
  }

  /**
   * Exports the validated, canonical `contract-bundle` and its `sha256:` digest. Contains names,
   * versions, descriptions, schemas and permissions only — never resolvers, secrets or the
   * runtime URL. The digest does not depend on registration order.
   */
  /**
   * Deletes a tenant's expired action results (idempotency entries past their 24 h retention),
   * from the first one, at most `maxPages` pages of 64 entries. Calls with new keys already sweep their tenant (at most
   * once a minute per process) and expired entries are taken over when their key returns, so
   * this is for a periodic job that also cleans up tenants that went quiet.
   *
   * @throws {EachformConfigError} without `storage`; the adapter's error when storage fails
   */
  async sweepActionResults(options: {
    readonly tenantId: string;
    readonly maxPages?: number;
  }): Promise<SweepActionResultsReport> {
    const port = this.#idempotency;
    if (!port) throw new EachformConfigError('sweepActionResults needs storage');
    const maxPages = options.maxPages ?? 16;
    if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 10_000) {
      throw new EachformConfigError('maxPages must be an integer from 1 to 10000');
    }
    let deleted = 0;
    let scanned = 0;
    for (let page = 0; page < maxPages; page += 1) {
      // oxlint-disable-next-line no-await-in-loop -- pages follow one another
      const result = await port.sweep(options.tenantId, Date.now(), page === 0);
      deleted += result.deleted;
      scanned += result.scanned;
      if (result.wrapped) return { deleted, scanned, complete: true };
    }
    return { deleted, scanned, complete: false };
  }

  exportContract(): ExportedContract {
    return exportBundle(this.#sources(), this.schemaWarnings());
  }

  /**
   * Exports the contract and writes it to `filePath` (e.g. `contracts/fieldservice.contract.json`)
   * for a host build script. Returns the export, including the digest to print.
   */
  async writeContract(filePath: string, options?: WriteContractOptions): Promise<ExportedContract> {
    const contract = this.exportContract();
    await writeContractFile(contract, filePath, options);
    return contract;
  }

  /**
   * Checks that a committed contract file (from {@link writeContract}) still matches what is
   * registered, comparing canonical JSON so formatting doesn't matter. For a CI drift check:
   * `if (!(await eachform.checkContract(file)).upToDate) process.exitCode = 1`.
   */
  checkContract(filePath: string): Promise<ContractCheck> {
    return checkContractFile(this.exportContract(), filePath);
  }

  /**
   * Evaluates the guards installed for `hook` against a host-built input snapshot. Call it inside
   * the authoritative mutation (after the host's own checks, before commit).
   *
   * Never throws. `allowed` is `true` only for a valid `allowed` outcome from the runtime; every
   * validation failure, timeout, transport error, non-200 status or invalid response is an
   * `unavailable` decision, which must block the operation like a denial.
   */
  evaluateGuard(hook: string, input: unknown, options: GuardCallOptions): Promise<GuardDecision> {
    this.#warnIfNoRuntime();
    return evaluateGuard(this.#guardDependencies(), hook, input, options);
  }

  /**
   * Without a runtime every guard fails closed and slots render nothing. Said once per server,
   * at the first call that needs the runtime, not at import (a `next build` imports the module
   * in many worker processes and makes no such call).
   */
  #warnIfNoRuntime(): void {
    if (this.#runtime || this.#warnedNoRuntime) return;
    this.#warnedNoRuntime = true;
    this.#logger.warn('eachform.runtime.not_configured', {
      detail:
        'no runtime is configured (e.g. EACHFORM_RUNTIME_URL, EACHFORM_RUNTIME_KEY_ID and EACHFORM_RUNTIME_SECRET for runtimeFromEnv()); every guard fails closed and slots render nothing',
    });
  }

  /**
   * Like {@link evaluateGuard}, but throws unless the operation is allowed.
   *
   * @throws {GuardDeniedError} with the denial reasons
   * @throws {GuardUnavailableError} when no valid decision exists (fail closed)
   */
  async assertAllowed(
    hook: string,
    input: unknown,
    options: GuardCallOptions,
  ): Promise<AllowedDecision> {
    const decision = await this.evaluateGuard(hook, input, options);
    if (decision.outcome === 'allowed' && decision.allowed) return decision;
    const codes = this.#hooks.get(hook)?.errorCodes;
    if (decision.outcome === 'denied') throw new GuardDeniedError(hook, decision, codes?.denied);
    throw new GuardUnavailableError(hook, decision, codes?.unavailable);
  }

  /**
   * Same-origin route for the browser SDK. Mount it on a POST route, e.g. in Next.js:
   * `export const POST = (request: Request) => eachform.handleSlotRequest(request);`
   * Never throws: failures are JSON error responses without internal details.
   */
  handleSlotRequest(request: Request): Promise<Response> {
    this.#warnIfNoRuntime();
    return handleSlotRequest(this.#slotDependencies(), request);
  }

  /**
   * Same-origin submit route for feature forms and buttons. Mount it on a POST route next to the
   * slot route, e.g. in Next.js (`app/api/eachform/submit/route.ts`):
   * `export const POST = (request: Request) => eachform.handleSubmitRequest(request);`
   * Same protections as the slot route; re-resolves the slot through the runtime, validates the
   * values, writes the record (compare-and-set) and runs the host action. Never throws: failures
   * are `application/problem+json`.
   */
  handleSubmitRequest(request: Request): Promise<Response> {
    this.#warnIfNoRuntime();
    return handleSubmitRequest(this.#slotDependencies(), request);
  }

  /**
   * Same-origin page submit route for record forms on feature pages (ADR-0016). Mount it once,
   * e.g. in Next.js (`app/api/eachform/page-submit/route.ts`):
   * `export const POST = (request: Request) => eachform.handlePageSubmitRequest(request);`
   * Same protections as the submit route; re-resolves the page through the runtime, checks the
   * page renders for this actor, validates the values, asks the surface's access class
   * (`create` with the page's anchor, `update` with the record's stored anchor) and writes the
   * record (compare-and-set). Never throws: failures are `application/problem+json`.
   */
  handlePageSubmitRequest(request: Request): Promise<Response> {
    this.#warnIfNoRuntime();
    return handlePageSubmitRequest(this.#pageDependencies(), request);
  }

  /**
   * Probes `GET /v1/health`. Never throws. The answer is unauthenticated (no response MAC), so
   * it is advisory: use it for readiness checks and dashboards, never to decide whether an
   * operation may proceed.
   */
  async runtimeHealth(options: { readonly timeoutMs?: number } = {}): Promise<RuntimeHealthReport> {
    const clock = deadlineClock();
    const started = clock.now();
    const index = this.#installationIndex;
    const indexStatus = () => (index ? { installationIndex: index.status() } : {});
    if (!this.#runtime) {
      return {
        reachable: false,
        healthy: false,
        reason: 'not_configured',
        detail: 'no runtime',
        latencyMs: 0,
      };
    }
    const result = await callRuntime(this.#runtime, {
      method: 'GET',
      path: '/v1/health',
      signed: false,
      deadline: started + (options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS),
      maxResponseBytes: DOCUMENTS['runtime-health'].maxBytes,
    });
    const latencyMs = clock.now() - started;
    if (!result.ok) {
      return {
        reachable: false,
        healthy: false,
        reason: result.kind,
        detail: result.detail,
        latencyMs,
        ...indexStatus(),
      };
    }
    let health: RuntimeHealth;
    try {
      health = parseDocument('runtime-health', result.body);
    } catch (error) {
      const detail = error instanceof ProtocolError ? error.message : 'invalid body';
      return {
        reachable: false,
        healthy: false,
        reason: 'invalid_response',
        detail,
        latencyMs,
        ...indexStatus(),
      };
    }
    const known = health.installationState === 'known';
    const state: RuntimeState =
      health.installationState === 'known' ? (health.state ?? 'active') : 'unknown';
    const generation = health.installationState === 'known' ? health.generation : null;
    const notAfter = (health.installationState === 'known' ? health.notAfter : undefined) ?? null;
    // Unauthenticated, so it may only raise the generation floor (which narrows the bypass).
    if (generation !== null) index?.observe(generation);
    if (state !== 'active') {
      this.#logger.warn('eachform.runtime.state', {
        state,
        mode: health.mode,
        generation,
        notAfter,
        detail:
          state === 'expired'
            ? "the runtime's snapshot lease ended: every guarded operation is blocked until it syncs a new snapshot from the control plane"
            : 'the runtime has no valid installation snapshot: every guarded operation is blocked until it activates one',
      });
    }
    return {
      reachable: true,
      healthy: health.status === 'ok' && known && state !== 'expired',
      health,
      mode: health.mode,
      state,
      generation,
      notAfter,
      latencyMs,
      ...indexStatus(),
    };
  }

  /**
   * Fetches and verifies the runtime's installation index now (it is also fetched after warm-up,
   * on each newer generation and every `refreshIntervalMs`). Never throws. `undefined` without
   * `installationIndex`.
   */
  async refreshInstallationIndex(): Promise<IndexRefreshResult | undefined> {
    return this.#installationIndex?.refresh();
  }

  /** The cached installation index, or `undefined` without `installationIndex`. */
  installationIndexStatus(): InstallationIndexStatus | undefined {
    return this.#installationIndex?.status();
  }

  /**
   * Stops background work (the periodic installation index refresh). The timer never keeps a
   * process alive; call this when a test or a hot reload discards a server.
   */
  close(): void {
    this.#installationIndex?.stopTimer();
  }

  #sources(): ContractSources {
    return {
      appId: this.appId,
      environment: this.environment,
      permissions: this.#permissions,
      resources: this.#resources,
      actions: this.#actions,
      hooks: this.#hooks,
      slots: this.#slots,
      components: this.#components,
      pageSurfaces: this.#pageSurfaces,
    };
  }

  #pageDependencies(): PageDependencies {
    return { ...this.#slotDependencies(), pageSurfaces: this.#pageSurfaces };
  }

  #guardDependencies(): GuardDependencies {
    return {
      appId: this.appId,
      environment: this.environment,
      runtime: this.#runtime,
      hooks: this.#hooks,
      logger: this.#logger,
      pendingWarmUp: () => this.#warmUp,
      installationIndex: this.#installationIndex,
    };
  }

  #actionDependencies(): ActionDependencies {
    return {
      appId: this.appId,
      environment: this.environment,
      actions: this.#actions,
      logger: this.#logger,
      onAudit: this.#onAudit,
      idempotency: this.#idempotency,
    };
  }

  #slotDependencies(): SlotHandlerDependencies {
    return {
      appId: this.appId,
      environment: this.environment,
      runtime: this.#runtime,
      resolveContext: this.#resolveContext,
      slots: this.#slots,
      resources: this.#resources,
      actions: this.#actions,
      storage: this.#storageService,
      actionDependencies: this.#actionDependencies(),
      journal: this.#storage
        ? storageJournalPort(this.#storage, { appId: this.appId, environment: this.environment })
        : undefined,
      onSubmitAudit: this.#onSubmitAudit,
      logger: this.#logger,
      options: this.#slotRoute,
      pendingWarmUp: () => this.#warmUp,
      rejectedOrigins: this.#rejectedOrigins,
      ...(this.#installationIndex
        ? {
            observeGeneration: (generation: number) => this.#installationIndex?.observe(generation),
          }
        : {}),
    };
  }

  /**
   * Validates a slot's resource or action allowlist: an array of distinct names of primitives
   * registered already, each needing only permissions the slot itself requires (unless
   * `slotPermissions` is `null`: a page surface's actions).
   */
  #slotAllowlist(
    label: string,
    kind: 'resource' | 'action',
    names: readonly string[] | undefined,
    registered: ReadonlyMap<string, { readonly permissions: readonly string[] }>,
    slotPermissions: readonly string[] | null,
  ): ReadonlySet<string> {
    if (names === undefined) return new Set();
    const plural = `${kind}s`;
    if (!Array.isArray(names)) {
      throw new EachformConfigError(`${label}: ${plural} must be an array of ${kind} names`);
    }
    const allowed = new Set<string>();
    for (const name of names) {
      if (typeof name !== 'string') {
        throw new EachformConfigError(`${label}: ${plural} must be an array of ${kind} names`);
      }
      if (allowed.has(name)) {
        throw new EachformConfigError(`${label}: ${kind} ${name} is listed twice`);
      }
      const primitive = registered.get(name);
      if (!primitive) {
        throw new EachformConfigError(
          `${label}: ${kind} ${name} is not registered (register ${plural} before the slots that use them)`,
        );
      }
      const missing =
        slotPermissions === null
          ? []
          : primitive.permissions.filter((p) => !slotPermissions.includes(p));
      if (missing.length > 0) {
        throw new EachformConfigError(
          `${label}: ${kind} ${name} needs permissions the slot does not require (${missing.join(', ')}); add them to the slot's permissions`,
        );
      }
      allowed.add(name);
    }
    return allowed;
  }

  #assertNew(map: ReadonlyMap<string, unknown>, name: string, label: string): void {
    if (map.has(name)) throw new EachformConfigError(`${label} is already registered`);
  }

  #schema(
    source: SchemaSource,
    direction: SchemaDirection,
    kind: RegistrationWarning['kind'],
    name: string,
    field: string,
  ): { compiled: CompiledSchema; warnings: RegistrationWarning[] } {
    let compiled: CompiledSchema;
    try {
      compiled = compileSchema(source, direction, `${kind} ${name} ${field}`);
    } catch (error) {
      if (error instanceof SchemaError) throw new EachformConfigError(error.message);
      throw error;
    }
    const warnings = compiled.warnings.map((warning): RegistrationWarning => ({
      kind,
      name,
      field,
      ...warning,
    }));
    if (this.#strictSchemas && warnings.length > 0) {
      const list = warnings.map((warning) => `${warning.path || '/'} ${warning.code}`).join(', ');
      throw new EachformConfigError(
        `${kind} ${name} ${field}: unsupported schema constructs (${list})`,
      );
    }
    return { compiled, warnings };
  }

  /**
   * Applies a registration, validates the whole resulting bundle against the protocol schema and
   * semantics (names, versions, descriptions, permissions, embedded schemas), and rolls back on
   * failure. Registration errors surface at startup, not at the first export.
   */
  #commit(
    label: string,
    apply: () => void,
    rollback: () => void,
    warnings: readonly RegistrationWarning[] = [],
  ): void {
    apply();
    try {
      validateValue('contract-bundle', buildBundle(this.#sources()));
    } catch (error) {
      rollback();
      if (error instanceof ProtocolError)
        throw new EachformConfigError(`${label}: ${error.message}`);
      throw error;
    }
    for (const warning of warnings) {
      this.#warnings.push(warning);
      this.#logger.warn('eachform.schema.warning', {
        kind: warning.kind,
        name: warning.name,
        field: warning.field,
        code: warning.code,
        path: warning.path,
        message: warning.message,
      });
    }
  }

  #registerComponent(name: string, options: ComponentOptions): void {
    const label = `component ${name}`;
    this.#assertNew(this.#components, name, label);
    const props = this.#schema(options.props, 'input', 'component', name, 'props');
    const record: RegisteredComponent = {
      name,
      version: options.version,
      description: options.description,
      props: props.compiled,
      catalog: checkCatalogOptions(label, options.catalog),
    };
    this.#commit(
      label,
      () => this.#components.set(name, record),
      () => this.#components.delete(name),
      props.warnings,
    );
  }
}

/**
 * Validates a slot's `records` option: an object with an `authorize` function and an optional
 * `collections` allowlist (feature id to distinct collection names). Checked at run time too:
 * plain JavaScript callers get the same errors.
 */
const RECORD_OPERATIONS: ReadonlySet<string> = new Set([
  'read',
  'list',
  'create',
  'update',
  'transition',
]);
const ACCESS_CLASS_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const ENTITY_NAME = /^[a-z][A-Za-z0-9]*$/;
const ROLE_NAME = /^[a-z][a-z0-9_.:-]{0,63}$/;

/** The top-level property names of a (compiled) context schema. */
function contextProperties(schema: unknown): ReadonlySet<string> {
  if (typeof schema !== 'object' || schema === null) return new Set();
  const properties: unknown = Reflect.get(schema, 'properties');
  if (typeof properties !== 'object' || properties === null) return new Set();
  return new Set(Object.keys(properties));
}

function isOperation(value: unknown): value is RecordOperation {
  return typeof value === 'string' && RECORD_OPERATIONS.has(value);
}

/**
 * Validates a page surface's access classes (ADR-0016): kebab-case names, a description, an
 * anchor entity and (optional) context field of the surface, known operations, roles per known
 * operation, and an `authorize` function.
 */
function registerAccessClasses(
  label: string,
  classes: Readonly<Record<string, AccessClassOptions<unknown>>> | undefined,
  contextFields: ReadonlySet<string>,
): ReadonlyMap<string, RegisteredAccessClass> {
  const registered = new Map<string, RegisteredAccessClass>();
  if (classes === undefined) return registered;
  const shape: unknown = classes;
  if (typeof shape !== 'object' || shape === null || Array.isArray(shape)) {
    throw new EachformConfigError(`${label}: accessClasses must map class names to options`);
  }
  const entries = Object.entries(classes);
  if (entries.length > 16) throw new EachformConfigError(`${label}: more than 16 access classes`);
  for (const [name, options] of entries) {
    const at = `${label}: access class ${name}`;
    if (!ACCESS_CLASS_NAME.test(name) || name.length > 64) {
      throw new EachformConfigError(`${at}: the name must be kebab-case (e.g. job-anchored)`);
    }
    const value: unknown = options;
    if (typeof value !== 'object' || value === null) {
      throw new EachformConfigError(`${at}: options must be an object`);
    }
    for (const key of Object.keys(options)) {
      if (!['description', 'anchor', 'operations', 'roles', 'authorize'].includes(key)) {
        throw new EachformConfigError(`${at}: no option ${key}`);
      }
    }
    if (typeof options.description !== 'string' || options.description.length === 0) {
      throw new EachformConfigError(`${at}: description is required`);
    }
    if (typeof options.authorize !== 'function') {
      throw new EachformConfigError(`${at}: authorize must be a function (deny by default)`);
    }
    const anchor: unknown = options.anchor;
    const entity: unknown =
      typeof anchor === 'object' && anchor !== null ? options.anchor.entity : undefined;
    if (typeof entity !== 'string' || !ENTITY_NAME.test(entity) || entity.length > 64) {
      throw new EachformConfigError(`${at}: anchor.entity must be an entity name (e.g. job)`);
    }
    const anchorContext = options.anchor.context;
    if (anchorContext !== undefined && !contextFields.has(anchorContext)) {
      throw new EachformConfigError(
        `${at}: anchor.context ${anchorContext} is not a property of the context schema`,
      );
    }
    const operationList: unknown = options.operations;
    if (
      !Array.isArray(operationList) ||
      operationList.length === 0 ||
      !operationList.every(isOperation) ||
      new Set(operationList).size !== operationList.length
    ) {
      throw new EachformConfigError(
        `${at}: operations must list read, list, create, update and/or transition, each once`,
      );
    }
    const operations = new Set<RecordOperation>(options.operations);
    const roles = new Map<RecordOperation, readonly string[]>();
    for (const [operation, names] of Object.entries(options.roles ?? {})) {
      const list: unknown = names;
      if (
        !isOperation(operation) ||
        !operations.has(operation) ||
        !Array.isArray(list) ||
        list.length === 0 ||
        list.length > 16 ||
        !list.every((role) => typeof role === 'string' && ROLE_NAME.test(role))
      ) {
        throw new EachformConfigError(
          `${at}: roles must map its operations to non-empty lists of role names`,
        );
      }
      roles.set(operation, [...(names ?? [])]);
    }
    registered.set(name, {
      name,
      description: options.description,
      anchor: { entity, context: anchorContext },
      operations,
      roles,
      authorize: options.authorize,
    });
  }
  return registered;
}

function slotRecords(
  label: string,
  records: SlotRecordOptions<unknown> | undefined,
): RegisteredSlot['records'] {
  if (records === undefined) return undefined;
  const shape: unknown = records;
  if (typeof shape !== 'object' || shape === null || Array.isArray(shape)) {
    throw new EachformConfigError(`${label}: records must be { authorize, collections? }`);
  }
  const { authorize, collections: allowlist } = records;
  if (typeof authorize !== 'function') {
    throw new EachformConfigError(
      `${label}: records.authorize must be a function (host authorization of each record access)`,
    );
  }
  for (const key of Object.keys(records)) {
    if (key !== 'authorize' && key !== 'collections') {
      throw new EachformConfigError(`${label}: records has no option ${key}`);
    }
  }
  if (allowlist === undefined) return { authorize, collections: undefined };
  const map: unknown = allowlist;
  if (typeof map !== 'object' || map === null || Array.isArray(map)) {
    throw new EachformConfigError(
      `${label}: records.collections must map feature ids to collection names`,
    );
  }
  const pairs = new Set<string>();
  for (const [feature, names] of Object.entries(allowlist)) {
    if (!PATTERNS.feature.test(feature) || feature.length > 64) {
      throw new EachformConfigError(
        `${label}: records.collections: ${feature} is not a feature id`,
      );
    }
    const list: unknown = names;
    if (!Array.isArray(list)) {
      throw new EachformConfigError(
        `${label}: records.collections.${feature} must be an array of collection names`,
      );
    }
    for (const name of list) {
      if (typeof name !== 'string' || !PATTERNS.collection.test(name)) {
        throw new EachformConfigError(
          `${label}: records.collections.${feature} must be an array of collection names`,
        );
      }
      const pair = `${feature}\n${name}`;
      if (pairs.has(pair)) {
        throw new EachformConfigError(
          `${label}: records.collections.${feature} lists ${name} twice`,
        );
      }
      pairs.add(pair);
    }
  }
  return { authorize, collections: pairs };
}

function createStorage(
  adapter: StorageAdapter | undefined,
  appId: string,
  environment: string,
  logger: Required<EachformLogger>,
): StorageService | undefined {
  if (adapter === undefined) return undefined;
  const methods = adapter as Partial<Record<keyof StorageAdapter, unknown>> | null;
  if (
    typeof methods?.get !== 'function' ||
    typeof methods.commit !== 'function' ||
    typeof methods.scan !== 'function'
  ) {
    throw new EachformConfigError('storage must be a storage adapter (get, commit, scan)');
  }
  return new StorageService({ adapter, scope: { appId, environment }, logger });
}

/**
 * SDK-internal: the storage service of `server`, or `undefined` without `storage`. The submit
 * and slot routes call `featureStorage(server)?.featureStore(context, feature)`. Not exported
 * from `@eachform/server`.
 */
export function featureStorage<THost>(server: EachformServer<THost>): StorageService | undefined {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the accessor ignores THost
  return storageOf(server as unknown as EachformServer<never>);
}

/**
 * Creates the server-side integration. Validates options and throws {@link EachformConfigError}
 * at startup for invalid ids, runtime settings or permission catalogs.
 */
export function createEachformServer<THost = undefined>(
  options: EachformServerOptions<THost>,
): EachformServer<THost> {
  return new EachformServer(options);
}

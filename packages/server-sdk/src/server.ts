import { DOCUMENTS, ProtocolError, parseDocument, validateValue } from '@adaptive/protocol';
import type { RuntimeHealth } from '@adaptive/protocol';

import type { ResolvedContext } from './context.ts';
import { buildBundle, checkContractFile, exportBundle, writeContractFile } from './contract.ts';
import type {
  ContractCheck,
  ContractSources,
  ExportedContract,
  WriteContractOptions,
} from './contract.ts';
import { AdaptiveConfigError, GuardDeniedError, GuardUnavailableError } from './errors.ts';
import type { AllowedDecision, GuardDecision } from './errors.ts';
import { evaluateGuard, warmUpGuardValidators } from './guard.ts';
import type { GuardCallOptions, GuardDependencies } from './guard.ts';
import { consoleLogger, safeLogger } from './logger.ts';
import type { AdaptiveLogger } from './logger.ts';
import type {
  ComponentOptions,
  HookOptions,
  RegisteredComponent,
  RegisteredHook,
  RegisteredResource,
  RegisteredSlot,
  RegistrationWarning,
  ResolveArgs,
  ResourceCallArgs,
  ResourceOptions,
  SlotOptions,
} from './registry.ts';
import { callRuntime, resolveRuntimeConfig, warmUpConnection } from './runtime-client.ts';
import type { ResolvedRuntime, RuntimeCallFailureKind, RuntimeConfig } from './runtime-client.ts';
import { SchemaError, compileSchema } from './schema.ts';
import type { CompiledSchema, InferValue, SchemaSource } from './schema.ts';
import {
  handleSlotRequest,
  validateSlotRouteOptions,
  warmUpSlotValidators,
} from './slot-handler.ts';
import type { SlotHandlerDependencies, SlotRouteOptions } from './slot-handler.ts';
import type { StorageAdapter } from './storage/adapter.ts';
import { StorageService } from './storage/feature-store.ts';
import type { SchemaDirection } from './zod.ts';

/** Options of {@link createAdaptiveServer}. */
export interface AdaptiveServerOptions<THost = undefined> {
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
  readonly logger?: AdaptiveLogger;
  /** Turn schema conversion warnings into registration errors. Default `false`. */
  readonly strictSchemas?: boolean;
  /** Same-origin slot route settings. */
  readonly slotRoute?: SlotRouteOptions;
  /**
   * Feature storage (ADR-0011): a storage adapter such as `postgresStore({ pool })` from
   * `@adaptive/server/storage/postgres`. Without it, features that declare storage cannot read
   * or write records.
   */
  readonly storage?: StorageAdapter;
}

/** A registered guard hook with typed helpers. */
export interface GuardHook<I> {
  readonly name: string;
  readonly version: string;
  /** {@link AdaptiveServer.evaluateGuard} for this hook. */
  evaluate(input: I, options: GuardCallOptions): Promise<GuardDecision>;
  /** {@link AdaptiveServer.assertAllowed} for this hook. */
  assertAllowed(input: I, options: GuardCallOptions): Promise<AllowedDecision>;
}

/** Result of {@link AdaptiveServer.runtimeHealth}. Never contains credentials. */
export type RuntimeHealthReport =
  | {
      readonly reachable: true;
      /** `status: ok`, protocol 1 and a known installation state. */
      readonly healthy: boolean;
      readonly health: RuntimeHealth;
      readonly latencyMs: number;
    }
  | {
      readonly reachable: false;
      readonly healthy: false;
      readonly reason: RuntimeCallFailureKind | 'invalid_response' | 'not_configured';
      readonly detail: string;
      readonly latencyMs: number;
    };

/** Reads a server's storage service; assigned in the class's static block (declared first: TDZ). */
let storageOf: (server: AdaptiveServer<never>) => StorageService | undefined;
const DEFAULT_HEALTH_TIMEOUT_MS = 1000;
/** Host error codes for guard errors (`hook(name, { errorCodes })`). */
const ERROR_CODE = /^[a-z][a-z0-9_.]{0,63}$/;

/**
 * The host's server-side Adaptive integration: contract registration and export, guard
 * evaluation and the same-origin slot route. Create it with {@link createAdaptiveServer}, once
 * per process, in a server-only module.
 */
export class AdaptiveServer<THost = undefined> {
  readonly appId: string;
  readonly environment: string;

  // Private fields: invisible to JSON.stringify, util.inspect and enumeration, so the secret
  // cannot leak through logging the server object.
  readonly #runtime: ResolvedRuntime | undefined;
  readonly #resolveContext: AdaptiveServerOptions<THost>['resolveContext'];
  readonly #logger: Required<AdaptiveLogger>;
  readonly #strictSchemas: boolean;
  readonly #slotRoute: SlotRouteOptions;
  readonly #permissions = new Map<string, { readonly description: string }>();
  readonly #resources = new Map<string, RegisteredResource>();
  readonly #hooks = new Map<string, RegisteredHook>();
  readonly #slots = new Map<string, RegisteredSlot>();
  readonly #components = new Map<string, RegisteredComponent>();
  readonly #warnings: RegistrationWarning[] = [];
  #warnedNoRuntime = false;
  /** Rejected browser origins already explained in the log. */
  readonly #rejectedOrigins = new Set<string>();
  /** The construction-time connection warm-up while it runs. */
  #warmUp: Promise<void> | undefined;
  /** Feature storage, when an adapter is configured. */
  readonly #storage: StorageService | undefined;

  static {
    storageOf = (server) => server.#storage;
  }

  constructor(options: AdaptiveServerOptions<THost>) {
    this.appId = options.appId;
    this.environment = options.environment;
    this.#logger = safeLogger(options.logger ?? consoleLogger);
    this.#strictSchemas = options.strictSchemas ?? false;
    try {
      validateSlotRouteOptions(options.slotRoute ?? {});
    } catch (error) {
      throw new AdaptiveConfigError(error instanceof Error ? error.message : 'invalid slotRoute');
    }
    const allowedOrigins = options.slotRoute?.allowedOrigins;
    this.#slotRoute = {
      ...options.slotRoute,
      ...(allowedOrigins ? { allowedOrigins: [...allowedOrigins] } : {}),
    };
    this.#resolveContext = options.resolveContext;
    if (options.resolveContext !== undefined && typeof options.resolveContext !== 'function') {
      throw new AdaptiveConfigError('resolveContext must be a function');
    }
    if (
      options.resolveContext !== undefined &&
      allowedOrigins === undefined &&
      options.slotRoute?.trustHostHeader !== true
    ) {
      this.#logger.warn('adaptive.slot.origins_not_configured', {
        detail:
          'slotRoute.allowedOrigins is not set: the slot route refuses every browser request that carries an Origin',
      });
    }
    try {
      this.#runtime = options.runtime ? resolveRuntimeConfig(options.runtime) : undefined;
    } catch (error) {
      throw new AdaptiveConfigError(
        error instanceof Error ? error.message : 'invalid runtime config',
      );
    }
    for (const [name, permission] of Object.entries(options.permissions ?? {})) {
      this.#permissions.set(name, { description: permission.description });
    }
    // Validate app id, environment and the permission catalog now, not at first export.
    this.#commit(
      'createAdaptiveServer',
      () => undefined,
      () => undefined,
    );
    for (const [name, component] of Object.entries(options.components ?? {})) {
      this.#registerComponent(name, component);
    }
    this.#storage = createStorage(options.storage, this.appId, this.environment, this.#logger);
    if (this.#runtime?.warmUp) this.#startWarmUp(this.#runtime);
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
      if (result.connected) this.#logger.debug('adaptive.runtime.connected', fields);
      else this.#logger.warn('adaptive.runtime.unreachable_at_startup', fields);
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
      throw new AdaptiveConfigError(`${label}: authorize and resolve must be functions`);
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
    };
    this.#commit(
      label,
      () => this.#resources.set(name, record),
      () => this.#resources.delete(name),
      [...input.warnings, ...output.warnings],
    );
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
      throw new AdaptiveConfigError(`${label}: mode must be 'guard'`);
    }
    if ((options.failurePolicy as string) !== 'deny') {
      throw new AdaptiveConfigError(`${label}: failurePolicy must be 'deny'`);
    }
    if (
      !Number.isInteger(options.deadlineMs) ||
      options.deadlineMs < 1 ||
      options.deadlineMs > 100
    ) {
      throw new AdaptiveConfigError(`${label}: deadlineMs must be an integer from 1 to 100`);
    }
    const errorCodes = {
      denied: options.errorCodes?.denied ?? 'guard_denied',
      unavailable: options.errorCodes?.unavailable ?? 'guard_unavailable',
    };
    for (const code of Object.values(errorCodes)) {
      if (typeof code !== 'string' || !ERROR_CODE.test(code)) {
        throw new AdaptiveConfigError(`${label}: errorCodes must match ${ERROR_CODE.source}`);
      }
    }
    const record: RegisteredHook = {
      name,
      version: options.version,
      description: options.description,
      input: input.compiled,
      deadlineMs: options.deadlineMs,
      errorCodes,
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

  /** Registers a UI slot (a named place in the host UI with a typed context hint). */
  slot<C extends SchemaSource>(name: string, options: SlotOptions<C>): void {
    const label = `slot ${name}`;
    this.#assertNew(this.#slots, name, label);
    const context = this.#schema(options.context, 'input', 'slot', name, 'context');
    const permissions = [...(options.permissions ?? [])];
    const resources = this.#slotResources(label, options.resources, permissions);
    const record: RegisteredSlot = {
      name,
      version: options.version,
      description: options.description,
      context: context.compiled,
      permissions,
      resources,
    };
    this.#commit(
      label,
      () => this.#slots.set(name, record),
      () => this.#slots.delete(name),
      context.warnings,
    );
    warmUpSlotValidators();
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
   * `if (!(await adaptive.checkContract(file)).upToDate) process.exitCode = 1`.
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
    this.#logger.warn('adaptive.runtime.not_configured', {
      detail:
        'no runtime is configured (e.g. ADAPTIVE_RUNTIME_URL, ADAPTIVE_RUNTIME_KEY_ID and ADAPTIVE_RUNTIME_SECRET for runtimeFromEnv()); every guard fails closed and slots render nothing',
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
   * `export const POST = (request: Request) => adaptive.handleSlotRequest(request);`
   * Never throws: failures are JSON error responses without internal details.
   */
  handleSlotRequest(request: Request): Promise<Response> {
    this.#warnIfNoRuntime();
    return handleSlotRequest(this.#slotDependencies(), request);
  }

  /**
   * Probes `GET /v1/health`. Never throws. The answer is unauthenticated (no response MAC), so
   * it is advisory: use it for readiness checks and dashboards, never to decide whether an
   * operation may proceed.
   */
  async runtimeHealth(options: { readonly timeoutMs?: number } = {}): Promise<RuntimeHealthReport> {
    const started = Date.now();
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
    const latencyMs = Date.now() - started;
    if (!result.ok) {
      return {
        reachable: false,
        healthy: false,
        reason: result.kind,
        detail: result.detail,
        latencyMs,
      };
    }
    try {
      const health = parseDocument('runtime-health', result.body);
      const healthy = health.status === 'ok' && health.installationState === 'known';
      return { reachable: true, healthy, health, latencyMs };
    } catch (error) {
      const detail = error instanceof ProtocolError ? error.message : 'invalid body';
      return { reachable: false, healthy: false, reason: 'invalid_response', detail, latencyMs };
    }
  }

  #sources(): ContractSources {
    return {
      appId: this.appId,
      environment: this.environment,
      permissions: this.#permissions,
      resources: this.#resources,
      hooks: this.#hooks,
      slots: this.#slots,
      components: this.#components,
    };
  }

  #guardDependencies(): GuardDependencies {
    return {
      appId: this.appId,
      environment: this.environment,
      runtime: this.#runtime,
      hooks: this.#hooks,
      logger: this.#logger,
      pendingWarmUp: () => this.#warmUp,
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
      logger: this.#logger,
      options: this.#slotRoute,
      pendingWarmUp: () => this.#warmUp,
      rejectedOrigins: this.#rejectedOrigins,
    };
  }

  /**
   * Validates a slot's resource allowlist: an array of distinct names of resources registered
   * already, each needing only permissions the slot itself requires.
   */
  #slotResources(
    label: string,
    resources: readonly string[] | undefined,
    slotPermissions: readonly string[],
  ): ReadonlySet<string> {
    if (resources === undefined) return new Set();
    if (!Array.isArray(resources)) {
      throw new AdaptiveConfigError(`${label}: resources must be an array of resource names`);
    }
    const allowed = new Set<string>();
    for (const name of resources) {
      if (typeof name !== 'string') {
        throw new AdaptiveConfigError(`${label}: resources must be an array of resource names`);
      }
      if (allowed.has(name)) {
        throw new AdaptiveConfigError(`${label}: resource ${name} is listed twice`);
      }
      const resource = this.#resources.get(name);
      if (!resource) {
        throw new AdaptiveConfigError(
          `${label}: resource ${name} is not registered (register resources before the slots that use them)`,
        );
      }
      const missing = resource.permissions.filter((p) => !slotPermissions.includes(p));
      if (missing.length > 0) {
        throw new AdaptiveConfigError(
          `${label}: resource ${name} needs permissions the slot does not require (${missing.join(', ')}); add them to the slot's permissions`,
        );
      }
      allowed.add(name);
    }
    return allowed;
  }

  #assertNew(map: ReadonlyMap<string, unknown>, name: string, label: string): void {
    if (map.has(name)) throw new AdaptiveConfigError(`${label} is already registered`);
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
      if (error instanceof SchemaError) throw new AdaptiveConfigError(error.message);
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
      throw new AdaptiveConfigError(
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
        throw new AdaptiveConfigError(`${label}: ${error.message}`);
      throw error;
    }
    for (const warning of warnings) {
      this.#warnings.push(warning);
      this.#logger.warn('adaptive.schema.warning', {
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
    };
    this.#commit(
      label,
      () => this.#components.set(name, record),
      () => this.#components.delete(name),
      props.warnings,
    );
  }
}

function createStorage(
  adapter: StorageAdapter | undefined,
  appId: string,
  environment: string,
  logger: Required<AdaptiveLogger>,
): StorageService | undefined {
  if (adapter === undefined) return undefined;
  const methods = adapter as Partial<Record<keyof StorageAdapter, unknown>> | null;
  if (
    typeof methods?.get !== 'function' ||
    typeof methods.commit !== 'function' ||
    typeof methods.scan !== 'function'
  ) {
    throw new AdaptiveConfigError('storage must be a storage adapter (get, commit, scan)');
  }
  return new StorageService({ adapter, scope: { appId, environment }, logger });
}

/**
 * SDK-internal: the storage service of `server`, or `undefined` without `storage`. The submit
 * and slot routes call `featureStorage(server)?.featureStore(context, feature)`. Not exported
 * from `@adaptive/server`.
 */
export function featureStorage<THost>(server: AdaptiveServer<THost>): StorageService | undefined {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the accessor ignores THost
  return storageOf(server as unknown as AdaptiveServer<never>);
}

/**
 * Creates the server-side integration. Validates options and throws {@link AdaptiveConfigError}
 * at startup for invalid ids, runtime settings or permission catalogs.
 */
export function createAdaptiveServer<THost = undefined>(
  options: AdaptiveServerOptions<THost>,
): AdaptiveServer<THost> {
  return new AdaptiveServer(options);
}

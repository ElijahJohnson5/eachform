import { splitResolvedContext } from './browser-route.ts';
import { checkCatalogFile, writeCatalogFile } from './catalog-file.ts';
import type { CatalogCheck } from './catalog-file.ts';
import { exportCatalog } from './catalog.ts';
import type { ExportedCatalog } from './catalog.ts';
import type { TrustedContext } from './context.ts';
import { checkContractFile, exportBundle, writeContractFile } from './contract.ts';
import type { ContractCheck, ExportedContract, WriteContractOptions } from './contract.ts';
import { GuardDeniedError, GuardUnavailableError } from './errors.ts';
import type { AllowedDecision, GuardDecision } from './errors.ts';
import { openFleetAttestation, requestReadiness } from './guard-fleet.ts';
import type { AttestationClaims, ReadinessRequest, ReadinessResult } from './guard-fleet.ts';
import { evaluateGuard } from './guard.ts';
import type { GuardCallOptions } from './guard.ts';
import type { IndexRefreshResult, InstallationIndexStatus } from './installation-index.ts';
import { registerNavigation } from './navigation-register.ts';
import type { NavigationOptions } from './navigation-register.ts';
import { resolveNavigation } from './navigation-resolve.ts';
import type { NavigationMenu, ResolveNavigationOptions } from './navigation-resolve.ts';
import { handlePageRequest } from './page-browser-route.ts';
import { listNavigation, resolvePage } from './page-route.ts';
import type {
  ListNavigationOptions,
  NavigationItem,
  PageResult,
  ResolvePageOptions,
} from './page-route.ts';
import { handlePageSubmitRequest } from './page-submit.ts';
import { registerBlock, registerRegion } from './region-register.ts';
import type { BlockOptions, RegionOptions } from './region-register.ts';
import { resolveRegion } from './region-resolve.ts';
import type { RegionResolution, ResolveRegionOptions } from './region-resolve.ts';
import type {
  ActionOptions,
  HookOptions,
  PageSurfaceOptions,
  RegistrationWarning,
  ResourceOptions,
  SlotOptions,
} from './registry.ts';
import type { InferValue, SchemaSource } from './schema.ts';
import { describeServer } from './server-describe.ts';
import type { EachformDescription } from './server-describe.ts';
import { createHandler } from './server-handler.ts';
import type {
  ActionHandle,
  EachformServerOptions,
  GuardHook,
  RuntimeHealthReport,
  SweepActionResultsReport,
} from './server-options.ts';
import { registerAction, registerHook, registerResource } from './server-registration.ts';
import { runtimeHealth, sweepActionResults, warnIfNoRuntime } from './server-runtime.ts';
import { createServerState } from './server-setup.ts';
import {
  contractSources,
  guardDependencies,
  pageDependencies,
  slotDependencies,
} from './server-state.ts';
import type { ServerState } from './server-state.ts';
import { pageContextFrom, registerPageSurface, registerSlot } from './server-surfaces.ts';
import { withResolveUser } from './server-user.ts';
import { handleSlotRequest } from './slot-handler.ts';
import type { StorageService } from './storage/feature-store.ts';
import { resolveStudioPreview } from './studio-preview.ts';
import type { StudioPreviewSource } from './studio-preview.ts';
import { handleSubmitRequest } from './submit-handler.ts';

export type {
  ActionHandle,
  ActionInvokeOptions,
  EachformServerOptions,
  GuardHook,
  RuntimeHealthReport,
  RuntimeState,
  SweepActionResultsReport,
} from './server-options.ts';

/** Resource names the catalog marks authorable; none when the catalog cannot be exported. */
function authorableResources(catalog: () => ExportedCatalog): ReadonlySet<string> {
  try {
    const names = Object.values(catalog().catalog.capabilities)
      .filter((entry) => entry?.kind === 'resource' && entry.authorable)
      .map((entry) => entry?.name ?? '');
    return new Set(names);
  } catch {
    return new Set();
  }
}

/** Reads a server's storage service; assigned in the class's static block (declared first: TDZ). */
let storageOf: (server: EachformServer<never>) => StorageService | undefined;

/**
 * The host's server-side Eachform integration: contract registration and export, guard
 * evaluation and the same-origin slot route. Create it with {@link createEachformServer}, once
 * per process, in a server-only module.
 */
export class EachformServer<THost = undefined> {
  readonly appId: string;
  readonly environment: string;

  // One private field: invisible to JSON.stringify, util.inspect and enumeration, so the secret
  // cannot leak through logging the server object. The methods below delegate to SDK-internal
  // modules that take this state explicitly (server-setup, -registration, -surfaces, -runtime).
  readonly #state: ServerState<THost>;

  static {
    storageOf = (server) => server.#state.storageService;
  }

  /**
   * One route handler for every same-origin Eachform route (slots, submit, pages, page-submit
   * and, with `studio`, the Studio relay), dispatched on the path below `basePath`. Mount it on
   * one catch-all route, e.g. in Next.js (`app/api/eachform/[...eachform]/route.ts`):
   * `export const GET = eachform.handler; export const POST = eachform.handler;`
   * Bound: pass it around as it is. The per-route `handle…Request` methods stay available.
   */
  readonly handler: (request: Request) => Promise<Response>;

  /**
   * Live read-only preview of a Studio draft's page (E4, ADR-0030), for the Studio relay
   * (`createStudioHandlers({ preview })`; the built-in relay has it already): the draft page's
   * data read as the signed-in admin through this server's own resources, surfaces and access
   * classes, authorable resources only, nothing written. Bound.
   */
  readonly studioPreview: StudioPreviewSource;

  constructor(options: EachformServerOptions<THost>) {
    this.appId = options.appId;
    this.environment = options.environment;
    const state = createServerState(this, withResolveUser(options));
    this.#state = state;
    let authorable: ReadonlySet<string> | undefined;
    this.studioPreview = (input) =>
      resolveStudioPreview(
        {
          pages: pageDependencies(state),
          resolveContext: state.resolveContext,
          // The catalog's verdict, computed once registrations are done (the first preview).
          authorableResources: () => {
            authorable ??= authorableResources(() => this.exportCatalog());
            return authorable;
          },
        },
        input,
      );
    this.handler = createHandler<THost>({
      basePath: state.basePath,
      allowedOrigins: state.slotRoute.allowedOrigins,
      resolveContext: state.resolveContext,
      studio: options.studio,
      studioPreview: this.studioPreview,
      env: process.env,
      logger: state.logger,
      routes: new Map([
        ['slots', (request: Request) => this.handleSlotRequest(request)],
        ['submit', (request: Request) => this.handleSubmitRequest(request)],
        ['pages', (request: Request) => this.handlePageRequest(request)],
        ['page-submit', (request: Request) => this.handlePageSubmitRequest(request)],
      ]),
    });
  }

  /**
   * What this server is wired to (ids, which options are set, registered names), without
   * secrets. `eachform doctor` reads it.
   */
  describe(): EachformDescription {
    return describeServer(this.#state);
  }

  /**
   * The trusted context `resolveUser` (or `resolveContext`) gives for `request`: tenant and actor
   * only, or `null` without a signed-in user. For host code that needs the same answer as the
   * routes, and for `eachform doctor`.
   *
   * @throws {Error} when the resolver throws or returns a malformed context
   */
  async contextFor(request: Request): Promise<TrustedContext | null> {
    const resolve = this.#state.resolveContext;
    if (resolve === undefined) return null;
    const resolved: unknown = await resolve(request);
    if (resolved === null || resolved === undefined) return null;
    return splitResolvedContext(resolved).trusted;
  }

  /**
   * Registers a read-only resource that features can request data from. `authorize` is required
   * and runs first; it can hand what it loaded to `resolve` with `authorized(value)`.
   */
  resource<I extends SchemaSource, O extends SchemaSource, A = undefined>(
    name: string,
    options: ResourceOptions<I, O, THost, A>,
  ): void {
    registerResource(this.#state, name, options);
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
    return registerAction(this.#state, name, options);
  }

  /**
   * Registers a guard hook. v1 hooks are pure guards: `mode: 'guard'`, `failurePolicy: 'deny'`,
   * `deadlineMs` 1–100. The output is always the protocol `guard-result`, so there is no
   * `output` option.
   */
  hook<I extends SchemaSource>(name: string, options: HookOptions<I>): GuardHook<InferValue<I>> {
    registerHook(this.#state, name, options);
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
    registerSlot(this.#state, name, options);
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
    registerPageSurface(this.#state, name, options);
  }

  /**
   * Registers a host block (ADR-0031): a contract component the host renders inside a region,
   * with the region's context as its props. Register blocks before the regions that offer them.
   */
  block(name: string, options: BlockOptions): void {
    registerBlock(this.#state, name, options);
  }

  /**
   * Registers a replaceable region (ADR-0031): a slot whose installed feature, one per tenant,
   * rearranges the listed blocks (and may add read-only content of its own records). The
   * default is the blocks in order; hiding one is presentation, never access control.
   */
  region<C extends SchemaSource>(name: string, options: RegionOptions<C, THost>): void {
    registerRegion(this.#state, name, options);
  }

  /**
   * A region for the signed-in actor, for a server-rendered page (pass what `resolveContext`
   * would return). Never throws for runtime or tenant state: anything but a clean layout is the
   * default ({@link RegionResolution}).
   */
  resolveRegion(context: unknown, options: ResolveRegionOptions): Promise<RegionResolution> {
    return resolveRegion(this.#state, context, options);
  }

  /**
   * Registers a host menu (ADR-0041): the host's navigation entries (`navEntry`), each with a
   * stable id, label, link and the roles that already gate it, `reserved` or customizable, and
   * the page surface whose feature pages it lists. One installed feature per tenant may arrange
   * it (order, rename, group, hide); hiding is presentation, never access control.
   */
  navigation(name: string, options: NavigationOptions<THost>): void {
    registerNavigation(this.#state, name, options);
  }

  /**
   * The menu for the signed-in actor, for a server-rendered layout (pass what `resolveContext`
   * would return): the links the host shows this person, arranged by the tenant's profile.
   * Never throws for runtime or tenant state: anything but one clean profile is the host's usual
   * menu ({@link NavigationMenu}).
   */
  resolveNavigation(context: unknown, options?: ResolveNavigationOptions): Promise<NavigationMenu> {
    warnIfNoRuntime(this.#state);
    return resolveNavigation(this.#state, context, options);
  }

  /**
   * One page by slug for the signed-in actor, for a server-rendered route (e.g. Next.js
   * `app/custom/[slug]/page.tsx`). Pass what `resolveContext` would return for the request.
   * `not_found` covers no such page, a page this actor may not open and a page whose data could
   * not be served; render the host's ordinary 404 for it.
   */
  resolvePage(context: unknown, options: ResolvePageOptions): Promise<PageResult> {
    warnIfNoRuntime(this.#state);
    if (context === null || context === undefined) {
      return Promise.resolve({ status: 'not_found' });
    }
    return resolvePage(pageDependencies(this.#state), context, options);
  }

  /**
   * The navigation entries the signed-in actor may see (each authorized with `navigate`), for
   * the host's layout. Never throws for runtime or host failures: an outage lists nothing.
   */
  listNavigation(context: unknown, options?: ListNavigationOptions): Promise<NavigationItem[]> {
    warnIfNoRuntime(this.#state);
    if (context === null || context === undefined) return Promise.resolve([]);
    return listNavigation(pageDependencies(this.#state), context, options);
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
    return pageContextFrom(this.#state, surface, query);
  }

  /**
   * Same-origin page route for client-side page loads: POST `{ surface, slug, pageContext }`.
   * Same protections as the slot route; answers `page-response` or a uniform 404
   * `{ "error": "not_found" }`.
   */
  handlePageRequest(request: Request): Promise<Response> {
    warnIfNoRuntime(this.#state);
    return handlePageRequest(pageDependencies(this.#state), request);
  }

  /**
   * Exports the Capability Catalog for the current contract (ADR-0015): what feature authoring
   * may use, with diagnostics for everything left out. Never contains resolvers or secrets.
   */
  exportCatalog(): ExportedCatalog {
    return exportCatalog(contractSources(this.#state), this.exportContract());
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
    return [...this.#state.warnings];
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
    return sweepActionResults(this.#state, options);
  }

  exportContract(): ExportedContract {
    return exportBundle(contractSources(this.#state), this.schemaWarnings());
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
    warnIfNoRuntime(this.#state);
    return evaluateGuard(guardDependencies(this.#state), hook, input, options);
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
    const codes = this.#state.hooks.get(hook)?.errorCodes;
    if (decision.outcome === 'denied') throw new GuardDeniedError(hook, decision, codes?.denied);
    throw new GuardUnavailableError(hook, decision, codes?.unavailable);
  }

  /** The guard fleet's member names (`guardFleet`), in configuration order. */
  guardFleetMembers(): readonly string[] {
    return [...this.#state.fleet.keys()];
  }

  /**
   * Asks fleet member `member` for a readiness attestation for a tenant and hook (ADR-0021):
   * its instance and boot, the generation it serves, its lease, the guard set it enforces and
   * whether its kill switch denies the hook. Verified (MAC, kind, challenge) before it is
   * returned. Never throws.
   */
  attestGuardReadiness(
    member: string,
    request: ReadinessRequest,
    options: { readonly timeoutMs?: number } = {},
  ): Promise<ReadinessResult> {
    const runtime = this.#state.fleet.get(member);
    if (!runtime) {
      return Promise.resolve({
        ok: false,
        detail: `guard fleet member ${member} is not configured`,
      });
    }
    return requestReadiness(runtime, request, options.timeoutMs);
  }

  /**
   * Verifies an attestation token (a stored readiness token, or an allowed decision's
   * `receipt.token`) under fleet member `member`'s key. `undefined` if it does not verify.
   */
  openGuardAttestation(member: string, token: string): AttestationClaims | undefined {
    const runtime = this.#state.fleet.get(member);
    return runtime ? openFleetAttestation(runtime, token) : undefined;
  }

  /**
   * Same-origin route for the browser SDK. Mount it on a POST route, e.g. in Next.js:
   * `export const POST = (request: Request) => eachform.handleSlotRequest(request);`
   * Never throws: failures are JSON error responses without internal details.
   */
  handleSlotRequest(request: Request): Promise<Response> {
    warnIfNoRuntime(this.#state);
    return handleSlotRequest(slotDependencies(this.#state), request);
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
    warnIfNoRuntime(this.#state);
    return handleSubmitRequest(slotDependencies(this.#state), request);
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
    warnIfNoRuntime(this.#state);
    return handlePageSubmitRequest(pageDependencies(this.#state), request);
  }

  /**
   * Probes `GET /v1/health`. Never throws. The answer is unauthenticated (no response MAC), so
   * it is advisory: use it for readiness checks and dashboards, never to decide whether an
   * operation may proceed.
   */
  async runtimeHealth(options: { readonly timeoutMs?: number } = {}): Promise<RuntimeHealthReport> {
    return runtimeHealth(this.#state, options);
  }

  /**
   * Fetches and verifies the runtime's installation index now (it is also fetched after warm-up,
   * on each newer generation and every `refreshIntervalMs`). Never throws. `undefined` without
   * `installationIndex`.
   */
  async refreshInstallationIndex(): Promise<IndexRefreshResult | undefined> {
    return this.#state.installationIndex?.refresh();
  }

  /** The cached installation index, or `undefined` without `installationIndex`. */
  installationIndexStatus(): InstallationIndexStatus | undefined {
    return this.#state.installationIndex?.status();
  }

  /**
   * Stops background work (the periodic installation index refresh). The timer never keeps a
   * process alive; call this when a test or a hot reload discards a server.
   */
  close(): void {
    this.#state.installationIndex?.stopTimer();
  }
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

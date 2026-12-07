/** Registration option types and the internal registry records. */

import type { Authorized } from './authorized.ts';
import type { TrustedContext } from './context.ts';
import type { Denied } from './denied.ts';
import type { GuardErrorCodes } from './errors.ts';
import type { CompiledSchema, InferValue, SchemaSource } from './schema.ts';
import type { WritableAnchorOptions } from './writable-anchor.ts';

/** Arguments passed to a resource's `authorize` and `resolve`. */
export interface ResourceCallArgs<I, THost = undefined> {
  /** Tenant from the trusted context (never from the browser). */
  readonly tenantId: string;
  /** Actor from the trusted context (never from the browser). */
  readonly actor: TrustedContext['actor'];
  /** The trusted context `resolveContext` returned (`tenantId` and `actor` only). */
  readonly context: TrustedContext;
  /**
   * The host's own session or actor object that `resolveContext` returned as `host`, for the
   * host's own access rules. Stays in the process: never sent to the runtime, logged or exported.
   */
  readonly host: THost;
  /** Input validated against the resource's input schema. Treat it as untrusted feature data. */
  readonly input: I;
  /** Feature that requested the data. */
  readonly feature: string;
  /** Slot being rendered. */
  readonly slot: string;
  readonly traceId: string;
  /** Aborted when the resource deadline elapses. */
  readonly signal: AbortSignal;
}

/** Arguments passed to a resource's `resolve`: the call arguments plus what `authorize` granted. */
export interface ResolveArgs<I, THost = undefined, A = undefined> extends ResourceCallArgs<
  I,
  THost
> {
  /**
   * The value `authorize` passed to {@link authorized}, or `undefined` when it returned `true`.
   */
  readonly authorized: A;
}

/** Options of {@link EachformServer.resource}. */
export interface ResourceOptions<
  I extends SchemaSource,
  O extends SchemaSource,
  THost = undefined,
  A = undefined,
> {
  /** SemVer of this resource contract. */
  readonly version: string;
  /** Plain-text description for reviewers and authoring tools (exported in the contract). */
  readonly description: string;
  /** Input schema (JSON Schema 2020-12 or Zod 4). */
  readonly input: I;
  /** Output schema (JSON Schema 2020-12 or Zod 4). The resolved value is validated against it. */
  readonly output: O;
  /**
   * Permission scopes a feature installation must be granted to use this resource. Each must be
   * declared in `createEachformServer({ permissions })`. The runtime enforces grants.
   */
  readonly permissions?: readonly string[];
  /**
   * Host authorization for this actor and input. Required. Allows the call only by returning
   * exactly `true`, or `authorized(value)` to hand what it loaded to `resolve` (one read per
   * call). Anything else (`false`, `null`, a record, a plain `{ value }`), or a throw, drops the
   * panel before `resolve` runs. Runs in the host process.
   */
  readonly authorize: (
    args: ResourceCallArgs<InferValue<I>, THost>,
  ) => boolean | Authorized<A> | Promise<boolean | Authorized<A>>;
  /**
   * Builds the output, scoped to `tenantId`, only after `authorize` allowed the call; receives
   * the granted value as `authorized`. Returning `null`/`undefined` drops the panel (not found).
   * Runs in the host process.
   */
  readonly resolve: (args: ResolveArgs<InferValue<I>, THost, A>) => unknown;
  /** Capability Catalog metadata ({@link CatalogOptions}). Not part of the contract. */
  readonly catalog?: CatalogOptions;
}

/**
 * A relationship the catalog cannot infer: the value at `field` (a JSON Pointer into this
 * primitive's context, input or output instance, e.g. `/jobId` or `/items/id`) identifies an
 * `entity` (e.g. `job`), optionally readable through the `target` capability
 * (`resource:jobs.get`).
 */
export interface CatalogRelationship {
  readonly type: 'names';
  readonly field: string;
  readonly entity: string;
  readonly target?: string;
  /**
   * On a list, the JSON Pointer to each element's name (e.g. `/items/name` beside `field`
   * `/items/id`): features then offer and show references to `entity` by this name (ADR-0035).
   */
  readonly label?: string;
  readonly description?: string;
}

/**
 * Provider metadata for the Capability Catalog (`writeCatalog`), only where it cannot be inferred
 * from the registration. Never part of the contract and never an access grant.
 */
export interface CatalogOptions {
  /**
   * Whether feature plans may use this capability. Default `false`: a capability becomes
   * authorable only by the provider's explicit choice, and only when its permissions and
   * meaning are known (the catalog reports why it is not).
   */
  readonly authorable?: boolean;
  /** Domain meaning the description and types do not carry (units, what a state means). */
  readonly meaning?: string;
  readonly relationships?: readonly CatalogRelationship[];
  /**
   * Actions only: what the action changes in the host, for plan authors and installers
   * (ADR-0018). Required for an authorable action; the catalog adds that it runs at most once
   * per idempotency key and is not transactional with anything else.
   */
  readonly effect?: { readonly description: string };
  /**
   * Roles the host declares may use this capability (for a page surface, the roles its own rule
   * admits; for an action, the roles that may run it). Descriptive metadata for authoring
   * (ADR-0023): it never grants anything, and the host's own rule still decides each request.
   * Each must be a role of the server's `roles` option when that option is set.
   */
  readonly roles?: readonly string[];
}

/** Arguments passed to an action's `authorize` and `run`. */
export interface ActionCallArgs<I, THost = undefined> {
  /** Tenant from the trusted context (never from the browser). */
  readonly tenantId: string;
  /** Actor from the trusted context (never from the browser). */
  readonly actor: TrustedContext['actor'];
  /** The trusted context `resolveContext` returned (`tenantId` and `actor` only). */
  readonly context: TrustedContext;
  /** The host's own object `resolveContext` returned as `host` (stays in the process). */
  readonly host: THost;
  /** Input validated against the action's input schema. Treat it as untrusted feature data. */
  readonly input: I;
  /** Feature whose panel triggered the call; `undefined` when host code invoked it directly. */
  readonly feature: string | undefined;
  /** Slot of that panel; `undefined` when host code invoked it directly. */
  readonly slot: string | undefined;
  readonly traceId: string;
  /** Aborted when the action's deadline elapses. */
  readonly signal: AbortSignal;
}

/** Arguments passed to an action's `run`: the call arguments, the grant and the request key. */
export interface ActionRunArgs<I, THost = undefined, A = undefined> extends ActionCallArgs<
  I,
  THost
> {
  /** The value `authorize` passed to {@link authorized}, or `undefined` when it returned `true`. */
  readonly authorized: A;
  /**
   * The call's idempotency key. The SDK already runs `run` at most once per key and tenant while
   * the stored result lives (24 h); pass it on to your own write (e.g. a unique column) to make
   * the effect itself idempotent across a timeout (see `action_timeout`).
   */
  readonly idempotencyKey: string;
}

/** Options of {@link EachformServer.action}. */
export interface ActionOptions<
  I extends SchemaSource,
  O extends SchemaSource,
  THost = undefined,
  A = undefined,
> {
  /** SemVer of this action contract. */
  readonly version: string;
  /** Plain-text description for reviewers and authoring tools (exported in the contract). */
  readonly description: string;
  /** Input schema (JSON Schema 2020-12 or Zod 4). Validated before `authorize`. */
  readonly input: I;
  /** Output schema. `run`'s result is validated against it before it is stored or returned. */
  readonly output: O;
  /** Permission scopes a feature installation must be granted to trigger this action. */
  readonly permissions?: readonly string[];
  /**
   * Host authorization for this actor and input. Required, runs first. Allows the call only by
   * returning exactly `true`, or `authorized(value)` to hand what it loaded to `run`. Anything
   * else, or a throw, refuses the call before any write.
   */
  readonly authorize: (
    args: ActionCallArgs<InferValue<I>, THost>,
  ) => boolean | Authorized<A> | Promise<boolean | Authorized<A>>;
  /** Performs the operation, scoped to `tenantId`. Its result must match `output`. */
  readonly run: (args: ActionRunArgs<InferValue<I>, THost, A>) => unknown;
  /** Deadline for `authorize` and for `run`, each. Default 10 000 ms, 1–60 000. */
  readonly timeoutMs?: number;
  /** Capability Catalog metadata ({@link CatalogOptions}). Not part of the contract. */
  readonly catalog?: CatalogOptions;
}

export interface RegisteredAction {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly input: CompiledSchema;
  readonly output: CompiledSchema;
  readonly permissions: readonly string[];
  readonly authorize: (args: ActionCallArgs<unknown, unknown>) => unknown;
  readonly run: (args: ActionRunArgs<unknown, unknown, unknown>) => unknown;
  readonly timeoutMs: number;
  readonly catalog?: CatalogOptions | undefined;
}

/** Options of {@link EachformServer.hook}. v1 hooks are pure guards that fail closed. */
export interface HookOptions<I extends SchemaSource> {
  readonly version: string;
  readonly description: string;
  /**
   * Input snapshot schema (business data only: the actor travels in the trusted context, ADR-0006
   * gate decision 3). Guard input is validated against it before anything is sent.
   */
  readonly input: I;
  /** The only mode in v1. */
  readonly mode: 'guard';
  /** The only policy in v1: a missing or invalid decision blocks the operation. */
  readonly failurePolicy: 'deny';
  /** Budget for the whole evaluation including the runtime call, 1–100 ms. */
  readonly deadlineMs: number;
  /**
   * Your API's error codes for this hook's `GuardDeniedError`/`GuardUnavailableError` (`code`,
   * and `code` in their problem details), e.g. `{ denied: 'completion_blocked' }`. Host
   * configuration only: not part of the contract. Pattern `^[a-z][a-z0-9_.]{0,63}$`.
   */
  readonly errorCodes?: GuardErrorCodes;
  /** Capability Catalog metadata ({@link CatalogOptions}). Not part of the contract. */
  readonly catalog?: CatalogOptions;
}

/** Arguments passed to a slot's {@link SlotRecordOptions.authorize}. */
export interface RecordAuthorizeArgs<THost = undefined> {
  /** Tenant from the trusted context (never from the browser). */
  readonly tenantId: string;
  /** Actor from the trusted context (never from the browser). */
  readonly actor: TrustedContext['actor'];
  /** The trusted context `resolveContext` returned (`tenantId` and `actor` only). */
  readonly context: TrustedContext;
  /** The host's own object `resolveContext` returned as `host` (stays in the process). */
  readonly host: THost;
  /** Feature whose collection holds the record (from the runtime's authenticated resolution). */
  readonly feature: string;
  /** The feature's collection (granted to the installation by the runtime). */
  readonly collection: string;
  /**
   * Record id, substituted by the runtime from the slot context (e.g. the `jobId` the page
   * passed). A hint the browser chose: check that this actor may see what it names.
   */
  readonly id: string;
  /** `read`: a panel renders the record; `write`: a form saves it. */
  readonly access: 'read' | 'write';
  /** Slot being rendered or submitted. */
  readonly slot: string;
  readonly traceId: string;
  /** Aborted when the deadline (the slot route's `resourceTimeoutMs`) elapses. */
  readonly signal: AbortSignal;
}

/**
 * Feature records in a slot's panels (record sources, forms with `saveRecord`). Without it, every
 * panel that reads or saves a record is dropped from the slot and refused by the submit route:
 * record access is denied by default (WP-P2R finding 2, ADR-0012).
 */
export interface SlotRecordOptions<THost = undefined> {
  /**
   * Host authorization of one record access by this actor. Required. Runs for every record a
   * panel reads (each render, also the render gate of a submit) and for every record a form
   * writes, with the per-call deadline of resources. Allows the access only by returning (or
   * resolving to) exactly `true`; anything else, a throw or the deadline drops the panel (read)
   * or refuses the submit (write). Typically: may this actor see the host object the id names
   * (`id` is the slot context value, e.g. a job id), and may they edit it for `write`.
   */
  readonly authorize: (args: RecordAuthorizeArgs<THost>) => boolean | Promise<boolean>;
  /**
   * Optional host allowlist of the feature collections panels in this slot may read and write,
   * by feature id: `{ 'installation-compliance': ['inspections'] }`. When set, a panel using any
   * other (feature, collection) is dropped whatever the runtime says, so a forged or compromised
   * runtime answer cannot point a slot at another feature's records. When omitted, `authorize`
   * sees every (feature, collection) the runtime resolves and must check them itself.
   */
  readonly collections?: Readonly<Record<string, readonly string[]>>;
}

/** Options of {@link EachformServer.slot}. */
export interface SlotOptions<C extends SchemaSource, THost = undefined> {
  readonly version: string;
  readonly description: string;
  /** Schema of the slot context hint the page passes (e.g. `{ jobId }`). Never a credential. */
  readonly context: C;
  /**
   * Permission scopes an installation needs to render into this slot at all, whatever its panel
   * reads or calls. May be empty: each allowlisted resource and action keeps its own permissions.
   */
  readonly permissions?: readonly string[];
  /**
   * Host allowlist: the registered resources that panels in this slot may request data from.
   * The slot route runs a resource for a panel only if it is listed here, whatever the runtime
   * says, so a compromised or impersonated runtime cannot widen what a slot exposes. Each must
   * be registered before the slot. Its permissions need not be among the slot's: the contract
   * states them on the resource, an installation is granted them separately, and the runtime
   * withholds a panel reading a resource whose permissions its installation was not granted.
   * Default: none, so only panels without data render. Not part of the contract.
   */
  readonly resources?: readonly string[];
  /**
   * Host allowlist: the registered actions that panels in this slot may trigger (a form's
   * `thenAction`, a `button`). Same rules as {@link resources}: each registered before the
   * slot, its permissions its own (the runtime withholds a panel whose actions its installation
   * was not granted), default none. A panel that references any other action is dropped, and
   * the submit route refuses it, whatever the runtime says. Not part of the contract.
   */
  readonly actions?: readonly string[];
  /**
   * Host authorization of feature records in this slot ({@link SlotRecordOptions}). Default
   * none: panels that read or save records are dropped. Not part of the contract.
   */
  readonly records?: SlotRecordOptions<THost>;
  /**
   * Access classes by name, as on a page surface ({@link PageSurfaceOptions.accessClasses}): how
   * panels in this slot reach a feature's own records anchored to the slot context (a list of
   * the equipment on this job). A collection whose `access.class` names one is read and listed
   * through it (queries included), with the class's roles and `authorize` on every record; any
   * other collection keeps the {@link records} rule. Creating records stays on pages. Required
   * for a slot that feature plans may place panels in (`catalog: { authorable: true }`). Not part
   * of the contract.
   */
  readonly accessClasses?: Readonly<Record<string, AccessClassOptions<THost>>>;
  /** Capability Catalog metadata ({@link CatalogOptions}). Not part of the contract. */
  readonly catalog?: CatalogOptions;
}

/** Arguments passed to a page surface's {@link PageSurfaceOptions.authorize}. */
export interface PageAuthorizeArgs<THost = undefined> {
  /** Tenant from the trusted context (never from the browser). */
  readonly tenantId: string;
  /** Actor from the trusted context (never from the browser). */
  readonly actor: TrustedContext['actor'];
  readonly context: TrustedContext;
  /** The host's own object `resolveContext` returned as `host` (stays in the process). */
  readonly host: THost;
  readonly surface: string;
  /** Feature and page id, from the runtime's authenticated resolution. */
  readonly feature: string;
  readonly page: string;
  readonly slug: string;
  /** `navigate`: list the page's navigation entry; `open`: render the page. */
  readonly operation: 'navigate' | 'open';
  readonly traceId: string;
  /** Aborted when the deadline (the slot route's `resourceTimeoutMs`) elapses. */
  readonly signal: AbortSignal;
}

/** An operation on feature records under an access class (ADR-0016). */
export type RecordOperation = 'read' | 'list' | 'create' | 'update' | 'transition';

/** Arguments passed to an access class's {@link AccessClassOptions.authorize}. */
export interface AccessAuthorizeArgs<THost = undefined> {
  /** Tenant from the trusted context (never from the browser). */
  readonly tenantId: string;
  /** Actor from the trusted context (never from the browser). */
  readonly actor: TrustedContext['actor'];
  readonly context: TrustedContext;
  /** The host's own object `resolveContext` returned as `host` (stays in the process). */
  readonly host: THost;
  /** The page surface, or the slot a panel reads from. */
  readonly surface: string;
  /** Feature and collection, from the runtime's authenticated resolution. */
  readonly feature: string;
  readonly collection: string;
  readonly operation: RecordOperation;
  /**
   * The id of the host entity the record is anchored to: for `read`, `update` and `transition`
   * the stored
   * record's anchor field, for `create` the value the page sets from its route context, for
   * `list` the query's equality on the anchor field, or `null` when the list is not anchored
   * (each listed record is then authorized for `read` with its own anchor).
   */
  readonly anchor: string | null;
  /** The record id, for `read`, `update` and `transition`. */
  readonly recordId?: string;
  readonly traceId: string;
  /** Aborted when the deadline (the slot route's `resourceTimeoutMs`) elapses. */
  readonly signal: AbortSignal;
}

/**
 * A host access class (ADR-0016): the host's reusable rule for feature records anchored to one
 * of its entities (e.g. records about a job follow the job's own access rules), registered once
 * on a page surface and applied to every collection whose `access.class` names it, whatever the
 * feature. Deny by default: an operation not listed, an actor without a listed role, or an
 * `authorize` that does not return exactly `true` (or throws, or misses the deadline) is refused.
 */
export interface AccessClassOptions<THost = undefined> {
  /** What the class means, for plan authors (catalog). */
  readonly description: string;
  /**
   * The host entity records are anchored to (`entity`, a catalog entity name such as `job`) and
   * the route-context field of the surface that names it (`context`, e.g. `jobId`), where a
   * create or an anchored list takes the anchor from.
   */
  readonly anchor: { readonly entity: string; readonly context?: string };
  /** The operations this class allows at all. */
  readonly operations: readonly RecordOperation[];
  /** Roles an actor needs per operation (any one of them), checked before `authorize`. */
  readonly roles?: Partial<Readonly<Record<RecordOperation, readonly string[]>>>;
  /**
   * Which anchor entities accept writes, as catalog metadata (ADR-0039): e.g. `{ field:
   * 'status', not: ['completed'], description }`. Plans then offer create and edit links only
   * where a write would be accepted. Never decides a write: `authorize` still does.
   */
  readonly writable?: WritableAnchorOptions;
  /**
   * The host's rule for one operation by this actor on records anchored to `anchor`. Runs for
   * every record read, every listed record, every list, create and update (each request: a
   * role or access change takes effect on the next request). Allows only by exactly `true`.
   * Refuse with {@link denied}`(reason)` to tell the person why (shown next to the form), e.g.
   * a job that is completed; `false` refuses with the generic "This request is not allowed.".
   */
  readonly authorize: (
    args: AccessAuthorizeArgs<THost>,
  ) => boolean | Denied | Promise<boolean | Denied>;
}

/** Where a page surface's pages appear in the host's navigation (catalog metadata). */
export interface PageNavigationOptions {
  /** Placement name, e.g. `main`. */
  readonly placement: string;
  readonly description: string;
}

/** Options of {@link EachformServer.pageSurface}. */
export interface PageSurfaceOptions<C extends SchemaSource, THost = undefined> {
  readonly version: string;
  readonly description: string;
  /** Schema of the page's route context (e.g. `{ jobId? }`). A hint, never a credential. */
  readonly context: C;
  /**
   * Permission scopes an installation needs to place any page on this surface, whatever the page
   * reads or calls. May be empty: each allowlisted resource and action keeps its own permissions.
   */
  readonly permissions?: readonly string[];
  /**
   * Host allowlist of the resources pages on this surface may read (as for slots): each keeps its
   * own permissions, and the runtime withholds a page reading a resource whose permissions its
   * installation was not granted.
   */
  readonly resources?: readonly string[];
  /**
   * Host allowlist of the actions action-sequence steps on this surface's pages may call
   * (ADR-0018). As for resources, an action may need permissions the surface does not: each
   * installation is granted an action's permissions separately, and the runtime withholds a
   * page whose actions its installation was not granted. Default none.
   */
  readonly actions?: readonly string[];
  /** Host authorization of feature records on pages (as for slots). Default none. */
  readonly records?: SlotRecordOptions<THost>;
  /**
   * The route-context field that carries a record id (e.g. `recordId`), for pages that show or
   * edit one record. Must be a property of `context`. Catalog metadata for plan authors.
   */
  readonly recordContext?: string;
  /**
   * Access classes by name (kebab-case, e.g. `job-anchored`): how pages on this surface reach
   * records of feature collections that declare `access`. Default none: such pages render
   * nothing. Not part of the contract (catalog only).
   */
  readonly accessClasses?: Readonly<Record<string, AccessClassOptions<THost>>>;
  /** The navigation placement listing this surface's pages; without it, no entries. */
  readonly navigation?: PageNavigationOptions;
  /**
   * Host authorization of one page for this actor. Required: deny by default. Runs for every
   * navigation entry (`navigate`) and every page render (`open`), independently, with the
   * resource deadline; allows only by returning (or resolving to) exactly `true`. A page's
   * `audience` narrows further and never grants.
   */
  readonly authorize: (args: PageAuthorizeArgs<THost>) => boolean | Promise<boolean>;
  /** Capability Catalog metadata ({@link CatalogOptions}). Not part of the contract. */
  readonly catalog?: CatalogOptions;
}

/** A component in the host catalog (spec §5.5). */
export interface ComponentOptions {
  readonly version: string;
  readonly description: string;
  /** Short name people read (a host block's card title, e.g. `Inspection`). Catalog only. */
  readonly label?: string;
  readonly props: SchemaSource;
  /** Capability Catalog metadata ({@link CatalogOptions}). Not part of the contract. */
  readonly catalog?: CatalogOptions;
}

/** A schema conversion warning attached to the primitive and field it came from. */
export interface RegistrationWarning {
  readonly kind: 'resource' | 'action' | 'hook' | 'slot' | 'component' | 'pageSurface';
  readonly name: string;
  readonly field: string;
  readonly code: string;
  /** JSON Pointer into the generated schema. */
  readonly path: string;
  readonly message: string;
}

export interface RegisteredResource {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly input: CompiledSchema;
  readonly output: CompiledSchema;
  readonly permissions: readonly string[];
  readonly authorize: (args: ResourceCallArgs<unknown, unknown>) => unknown;
  readonly resolve: (args: ResolveArgs<unknown, unknown, unknown>) => unknown;
  readonly catalog?: CatalogOptions | undefined;
}

export interface RegisteredHook {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly input: CompiledSchema;
  readonly deadlineMs: number;
  /** Host error codes (not exported in the contract). */
  readonly errorCodes: Required<GuardErrorCodes>;
  readonly catalog?: CatalogOptions | undefined;
}

export interface RegisteredSlot {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly context: CompiledSchema;
  readonly permissions: readonly string[];
  /** Resources panels in this slot may request (host-side allowlist, not exported). */
  readonly resources: ReadonlySet<string>;
  /** Actions panels in this slot may trigger (host-side allowlist, not exported). */
  readonly actions: ReadonlySet<string>;
  /** Record authorization; `undefined`: panels with records are dropped (not exported). */
  readonly records:
    | {
        readonly authorize: (args: RecordAuthorizeArgs<unknown>) => unknown;
        /** `feature\ncollection` pairs, or `undefined` for any the runtime resolves. */
        readonly collections: ReadonlySet<string> | undefined;
      }
    | undefined;
  /** Access classes for panels' own records (host-side; catalog metadata only). */
  readonly accessClasses?: ReadonlyMap<string, RegisteredAccessClass>;
  readonly catalog?: CatalogOptions | undefined;
  /** Set when the slot is a replaceable region (`EachformServer.region`, ADR-0031). */
  readonly region?: RegisteredRegion | undefined;
  /** Set when the slot is a host menu (`EachformServer.navigation`, ADR-0041). */
  readonly menu?: RegisteredMenu | undefined;
}

/** One host entry of a menu (ADR-0041). */
export interface RegisteredMenuEntry {
  readonly id: string;
  readonly label: string;
  readonly href: string;
  readonly reserved: boolean;
  /** Roles that see it; `undefined`: every role (the host's `visible` may still narrow it). */
  readonly roles: readonly string[] | undefined;
  /** The host's own rule for who sees it, if any. */
  readonly visible: ((args: MenuVisibleArgs<unknown>) => unknown) | undefined;
}

/** What a menu entry's `visible` rule gets. */
export interface MenuVisibleArgs<THost> {
  readonly context: TrustedContext;
  readonly host: THost;
}

/** What makes a slot a host menu (ADR-0041). */
export interface RegisteredMenu {
  /** The host's entries, in the order of its default menu. */
  readonly entries: readonly RegisteredMenuEntry[];
  /** The page surface whose feature pages the menu lists, and their links. */
  readonly pages: { readonly surface: string; readonly href: (slug: string) => string } | undefined;
  /** Short name people read (e.g. `The main menu`). Catalog only. */
  readonly label: string;
  /** How long a render waits for the runtime before showing the default, in ms. */
  readonly timeoutMs: number;
}

/** What makes a slot a replaceable region (ADR-0031). */
export interface RegisteredRegion {
  /** The host blocks a layout may place, in the order of the host's default screen. */
  readonly blocks: readonly string[];
  /** Short name people read (e.g. `The job page`). Catalog only. */
  readonly label: string | undefined;
  /**
   * The region as a page surface (its access classes, read-only), so a layout reads feature
   * records exactly as a page does.
   */
  readonly surface: RegisteredPageSurface;
  /** How long a render waits for the runtime before showing the default, in ms. */
  readonly timeoutMs: number;
}

/** A registered access class (see {@link AccessClassOptions}). */
export interface RegisteredAccessClass {
  readonly name: string;
  readonly description: string;
  readonly anchor: { readonly entity: string; readonly context: string | undefined };
  readonly operations: ReadonlySet<RecordOperation>;
  /** Roles per operation; an operation absent here needs no particular role. */
  readonly roles: ReadonlyMap<RecordOperation, readonly string[]>;
  readonly writable: WritableAnchorOptions | undefined;
  readonly authorize: (args: AccessAuthorizeArgs<unknown>) => unknown;
}

export interface RegisteredPageSurface {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly context: CompiledSchema;
  readonly permissions: readonly string[];
  /** Route-context field carrying a record id. */
  readonly recordContext: string | undefined;
  /** Access classes by name (host-side; catalog metadata only). */
  readonly accessClasses: ReadonlyMap<string, RegisteredAccessClass>;
  /**
   * The surface as a slot record (`resources`, empty `actions`, `records`), so page panels go
   * through exactly the slot panel checks and resolution.
   */
  readonly slot: RegisteredSlot;
  readonly navigation: PageNavigationOptions | undefined;
  readonly authorize: (args: PageAuthorizeArgs<unknown>) => unknown;
  readonly catalog?: CatalogOptions | undefined;
}

export interface RegisteredComponent {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly label?: string | undefined;
  readonly props: CompiledSchema;
  readonly catalog?: CatalogOptions | undefined;
}

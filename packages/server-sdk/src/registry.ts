/** Registration option types and the internal registry records. */

import type { Authorized } from './authorized.ts';
import type { TrustedContext } from './context.ts';
import type { GuardErrorCodes } from './errors.ts';
import type { CompiledSchema, InferValue, SchemaSource } from './schema.ts';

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
  /** Permission scopes an installation needs to render into this slot. */
  readonly permissions?: readonly string[];
  /**
   * Host allowlist: the registered resources that panels in this slot may request data from.
   * The slot route runs a resource for a panel only if it is listed here, whatever the runtime
   * says, so a compromised or impersonated runtime cannot widen what a slot exposes. Each must
   * be registered before the slot, and its `permissions` must be a subset of this slot's
   * `permissions` (so the exported contract states every permission guarding data the slot can
   * show). Default: none, so only panels without data render. Not part of the contract.
   */
  readonly resources?: readonly string[];
  /**
   * Host allowlist: the registered actions that panels in this slot may trigger (a form's
   * `thenAction`, a `button`). Same rules as {@link resources}: each registered before the
   * slot, its permissions a subset of the slot's, default none. A panel that references any
   * other action is dropped, and the submit route refuses it, whatever the runtime says. Not
   * part of the contract.
   */
  readonly actions?: readonly string[];
  /**
   * Host authorization of feature records in this slot ({@link SlotRecordOptions}). Default
   * none: panels that read or save records are dropped. Not part of the contract.
   */
  readonly records?: SlotRecordOptions<THost>;
}

/** A component in the host catalog (spec §5.5). */
export interface ComponentOptions {
  readonly version: string;
  readonly description: string;
  readonly props: SchemaSource;
}

/** A schema conversion warning attached to the primitive and field it came from. */
export interface RegistrationWarning {
  readonly kind: 'resource' | 'action' | 'hook' | 'slot' | 'component';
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
}

export interface RegisteredHook {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly input: CompiledSchema;
  readonly deadlineMs: number;
  /** Host error codes (not exported in the contract). */
  readonly errorCodes: Required<GuardErrorCodes>;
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
}

export interface RegisteredComponent {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly props: CompiledSchema;
}

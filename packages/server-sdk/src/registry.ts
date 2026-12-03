/** Registration option types and the internal registry records. */

import type { TrustedContext } from './context.ts';
import type { CompiledSchema, InferValue, SchemaSource } from './schema.ts';

/** Arguments passed to a resource's `authorize` and `resolve`. */
export interface ResourceCallArgs<I> {
  /** Tenant from the trusted context (never from the browser). */
  readonly tenantId: string;
  /** Actor from the trusted context (never from the browser). */
  readonly actor: TrustedContext['actor'];
  /** The trusted context `resolveContext` returned. */
  readonly context: TrustedContext;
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

/** Options of {@link AdaptiveServer.resource}. */
export interface ResourceOptions<I extends SchemaSource, O extends SchemaSource> {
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
   * declared in `createAdaptiveServer({ permissions })`. The runtime enforces grants.
   */
  readonly permissions?: readonly string[];
  /**
   * Host authorization for this actor and input. Must return exactly `true` to allow; anything
   * else, or a throw, drops the panel. Runs before `resolve`, in the host process.
   */
  readonly authorize: (args: ResourceCallArgs<InferValue<I>>) => boolean | Promise<boolean>;
  /** Reads the data, scoped to `tenantId`. Runs in the host process, only after `authorize`. */
  readonly resolve: (args: ResourceCallArgs<InferValue<I>>) => unknown;
}

/** Options of {@link AdaptiveServer.hook}. v1 hooks are pure guards that fail closed. */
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
}

/** Options of {@link AdaptiveServer.slot}. */
export interface SlotOptions<C extends SchemaSource> {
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
}

/** A component in the host catalog (spec §5.5). */
export interface ComponentOptions {
  readonly version: string;
  readonly description: string;
  readonly props: SchemaSource;
}

/** A schema conversion warning attached to the primitive and field it came from. */
export interface RegistrationWarning {
  readonly kind: 'resource' | 'hook' | 'slot' | 'component';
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
  readonly authorize: (args: ResourceCallArgs<unknown>) => boolean | Promise<boolean>;
  readonly resolve: (args: ResourceCallArgs<unknown>) => unknown;
}

export interface RegisteredHook {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly input: CompiledSchema;
  readonly deadlineMs: number;
}

export interface RegisteredSlot {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly context: CompiledSchema;
  readonly permissions: readonly string[];
  /** Resources panels in this slot may request (host-side allowlist, not exported). */
  readonly resources: ReadonlySet<string>;
}

export interface RegisteredComponent {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly props: CompiledSchema;
}

/**
 * `@adaptive/server`: the host backend SDK. Server-only, Node-first, framework-neutral.
 *
 * - Register a small contract (resources, guard hooks, slots) with JSON Schema or Zod 4 schemas
 *   and export it as a canonical `contract-bundle` with a `sha256:` digest.
 * - Evaluate guards on the authoritative mutation path with signed, deadline-bound runtime calls
 *   that fail closed.
 * - Serve the same-origin slot route for `@adaptive/react` with a `(Request) => Response`
 *   handler. The browser never talks to the runtime.
 */

import { PROTOCOL_VERSION } from '@adaptive/protocol';
import type { ProtocolVersion } from '@adaptive/protocol';

/** Protocol major version this package speaks. */
export const SUPPORTED_PROTOCOL_VERSION: ProtocolVersion = PROTOCOL_VERSION;

export { AdaptiveServer, createAdaptiveServer } from './server.ts';
export type {
  ActionHandle,
  ActionInvokeOptions,
  AdaptiveServerOptions,
  GuardHook,
  RuntimeHealthReport,
} from './server.ts';
export type { ActionAuditEvent, ActionOutcome, AuditSink } from './actions.ts';
export type { ResolvedContext, TrustedContext } from './context.ts';
export { Authorized, authorized } from './authorized.ts';
export type { GuardCallOptions } from './guard.ts';
export {
  ActionError,
  AdaptiveConfigError,
  GuardBlockedError,
  GuardDeniedError,
  GuardUnavailableError,
  problemResponse,
} from './errors.ts';
export type {
  ActionErrorCode,
  ProblemDetails,
  BlockReason,
  GuardErrorCodes,
  GuardProblemDetails,
  AllowedDecision,
  AnyUnavailableKind,
  DeniedDecision,
  GuardDecision,
  RuntimeUnavailableDecision,
  SdkUnavailableDecision,
  SdkUnavailableKind,
  UnavailableDecision,
} from './errors.ts';
export type {
  ActionCallArgs,
  ActionOptions,
  ActionRunArgs,
  ComponentOptions,
  HookOptions,
  RegistrationWarning,
  ResolveArgs,
  ResourceCallArgs,
  ResourceOptions,
  SlotOptions,
} from './registry.ts';
export { jsonSchema } from './schema.ts';
export { protocolSchema } from './protocol-refs.ts';
export type {
  FromJsonSchema,
  InferValue,
  JsonSchemaObject,
  SchemaSource,
  TypedJsonSchema,
} from './schema.ts';
export type { SchemaWarning, SchemaWarningCode, ZodSchemaLike } from './zod.ts';
export type { ContractCheck, ExportedContract, WriteContractOptions } from './contract.ts';
export type { RuntimeConfig } from './runtime-client.ts';
export { RUNTIME_ENV, runtimeFromEnv } from './env.ts';
// TLS helpers (ADR-0010) live in `@adaptive/server/tls`; the runtime config uses this type.
export type { PostQuantumGroup, SecureTlsInput } from './tls.ts';
export { CSRF_HEADER, CSRF_HEADER_VALUE } from './slot-handler.ts';
export type { SlotRouteOptions } from './slot-handler.ts';
export { consoleLogger } from './logger.ts';
export type { AdaptiveLogger, LogFields } from './logger.ts';
export type { JsonObject, JsonValue } from './json-data.ts';
// Phase 2 draft contracts (docs/plans/phase2-shared-contracts.md); canonical types replace them.
export type {
  DraftSlotPanel,
  DraftSlotResponse,
  DraftUiNode,
  DraftUiTree,
  FormState,
  SubmitRequest,
  SubmitResponse,
} from './phase2-draft.ts';

// Feature storage (ADR-0011): the adapter contract and the record types. Adapters live in
// `@adaptive/server/storage/{postgres,redis,sqlite,memory}`, the conformance suite in
// `@adaptive/server/testing`.
export type {
  CommitOp,
  CommitResult,
  ScanOptions,
  ScanPage,
  StorageAdapter,
  StoredEntry,
} from './storage/adapter.ts';
export type { CollectionDeclaration, FeatureStorageDeclaration } from './storage/declaration.ts';
export { StorageConflictError, StorageError } from './storage/errors.ts';
export type { StorageErrorCode } from './storage/errors.ts';
export type {
  CollectionStore,
  FeatureStorageTarget,
  FeatureStore,
  PageOptions,
  WriteOptions,
} from './storage/feature-store.ts';
export type { FeatureRecord, RecordPage } from './storage/record.ts';
// Protocol documents the host sees (slot route responses, health probes), re-exported for
// convenience; `@adaptive/protocol` is the source of truth.
export type { RuntimeHealth, SlotPanel, SlotResponse, UiNode, UiTree } from '@adaptive/protocol';

/**
 * `@eachform/server`: the host backend SDK. Server-only, Node-first, framework-neutral.
 *
 * - Register a small contract (resources, guard hooks, slots) with JSON Schema or Zod 4 schemas
 *   and export it as a canonical `contract-bundle` with a `sha256:` digest.
 * - Evaluate guards on the authoritative mutation path with signed, deadline-bound runtime calls
 *   that fail closed.
 * - Serve the same-origin slot route for `@eachform/react` with a `(Request) => Response`
 *   handler. The browser never talks to the runtime.
 */

import { PROTOCOL_VERSION } from '@eachform/protocol';
import type { ProtocolVersion } from '@eachform/protocol';

/** Protocol major version this package speaks. */
export const SUPPORTED_PROTOCOL_VERSION: ProtocolVersion = PROTOCOL_VERSION;

export { EachformServer, createEachformServer } from './server.ts';
export { PROJECT_ENV, PROJECT_FILE, projectConfig } from './project-config.ts';
export type { ProjectConfigOptions, ProjectServerOptions } from './project-config.ts';
export { DEFAULT_BASE_PATH, STUDIO_ENV } from './server-handler.ts';
export type { EachformStudioOptions } from './server-handler.ts';
export type { StudioPreviewSource } from './studio-preview.ts';
export type { EachformDescription } from './server-describe.ts';
export type { EachformUser, ResolveUser } from './server-user.ts';
export { DEFAULT_REGION_TIMEOUT_MS } from './region-register.ts';
export type { BlockOptions, RegionMode, RegionOptions } from './region-register.ts';
export { regionBlocks } from './region-resolve.ts';
export { DEFAULT_MENU_TIMEOUT_MS, navEntry } from './navigation-register.ts';
export type { NavEntry, NavEntryOptions, NavigationOptions } from './navigation-register.ts';
export type {
  MenuDefaultReason,
  MenuPreviewBasis,
  NavigationMenu,
  ResolveNavigationOptions,
} from './navigation-resolve.ts';
export type { ArrangedItem, ArrangedLink } from '@eachform/protocol';
export type {
  RegionDefaultReason,
  RegionResolution,
  ResolveRegionOptions,
} from './region-resolve.ts';
export type {
  ActionHandle,
  ActionInvokeOptions,
  EachformServerOptions,
  GuardHook,
  RuntimeHealthReport,
  RuntimeState,
  SweepActionResultsReport,
} from './server.ts';
export type { ActionOutcome, AuditSink } from './actions.ts';
export type { SubmitAuditSink } from './submit-audit.ts';
export type { ResolvedContext, TrustedContext } from './context.ts';
export { Authorized, authorized } from './authorized.ts';
export { Denied, denied, MAX_DENIED_REASON } from './denied.ts';
export type { GuardCallOptions } from './guard.ts';
export { GUARD_FLEET_ENV, guardFleetFromEnv } from './guard-fleet.ts';
export {
  GUARD_REPORT_ENV,
  guardRolloutReporter,
  guardRolloutReporterFromEnv,
} from './guard-fleet-report.ts';
export type {
  GuardReportResult,
  GuardRolloutReport,
  GuardRolloutReporter,
  GuardRolloutReporterOptions,
  GuardRolloutState,
} from './guard-fleet-report.ts';
export type {
  AttestationClaims,
  GuardFleetConfig,
  GuardReceipt,
  ReadinessRequest,
  ReadinessResult,
} from './guard-fleet.ts';
export {
  GuardFenceError,
  checkReadiness,
  checkReceipt,
  newChallenge,
} from './guard-enforcement.ts';
export type { AttestationScope, ReadinessScope, ReceiptScope } from './guard-enforcement.ts';
export { guardSetDigest } from './attestation.ts';
export type { GuardSetMember } from './attestation.ts';
export {
  ActionError,
  EachformConfigError,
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
  IndexAllowedDecision,
  RuntimeAllowedDecision,
  RuntimeOutageKind,
  RuntimeUnavailableDecision,
  SdkUnavailableDecision,
  SdkUnavailableKind,
  UnavailableDecision,
} from './errors.ts';
export type {
  AccessAuthorizeArgs,
  AccessClassOptions,
  ActionCallArgs,
  ActionOptions,
  ActionRunArgs,
  CatalogOptions,
  CatalogRelationship,
  ComponentOptions,
  HookOptions,
  PageAuthorizeArgs,
  PageNavigationOptions,
  PageSurfaceOptions,
  RegistrationWarning,
  ResolveArgs,
  ResourceCallArgs,
  ResourceOptions,
  RecordAuthorizeArgs,
  RecordOperation,
  SlotOptions,
  SlotRecordOptions,
} from './registry.ts';
export type { WritableAnchorOptions } from './writable-anchor.ts';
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
export { CATALOG_VERSION } from './catalog.ts';
export type { CatalogCheck } from './catalog-file.ts';
export type { ExportedCatalog } from './catalog.ts';
export type {
  ListNavigationOptions,
  NavigationItem,
  PageResult,
  ResolvedPageView,
  ResolvePageOptions,
} from './page-route.ts';
export type { RuntimeConfig } from './runtime-client.ts';
export { RUNTIME_ENV, runtimeFromEnv } from './env.ts';
export { INSTALLATION_INDEX_ENV, installationIndexFromEnv } from './installation-index.ts';
export type {
  BypassRefusal,
  IndexRefreshOutcome,
  IndexRefreshResult,
  InstallationIndexOptions,
  InstallationIndexStatus,
} from './installation-index.ts';
// TLS helpers (ADR-0010) live in `@eachform/server/tls`; the runtime config uses this type.
export type { PostQuantumGroup, SecureTlsInput } from './tls.ts';
export { CSRF_HEADER, CSRF_HEADER_VALUE } from './slot-handler.ts';
export type { SlotRouteOptions } from './slot-handler.ts';
export { consoleLogger } from './logger.ts';
export type { EachformLogger, LogFields } from './logger.ts';
export type { JsonObject, JsonValue } from './json-data.ts';

// Feature storage (ADR-0011): the adapter contract and the record types. Adapters live in
// `@eachform/server/storage/{postgres,redis,sqlite,memory}`, the conformance suite in
// `@eachform/server/testing`.
export type {
  CommitOp,
  CommitResult,
  ScanOptions,
  ScanPage,
  StorageAdapter,
  StoredEntry,
} from './storage/adapter.ts';
export type { CollectionDefinition, FeatureStorage } from '@eachform/protocol';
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
// convenience; `@eachform/protocol` is the source of truth.
export type {
  ActionAuditEvent,
  FeatureRecord as ProtocolFeatureRecord,
  RuntimeHealth,
  SlotPanel,
  SlotResponse,
  SubmitProblem,
  SubmitRequest,
  SubmitResponse,
  UiNode,
  UiTree,
} from '@eachform/protocol';

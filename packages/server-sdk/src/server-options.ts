import type { RuntimeHealth } from '@eachform/protocol';

import type { AuditSink } from './actions.ts';
import type { ResolvedContext, TrustedContext } from './context.ts';
import type { AllowedDecision, GuardDecision } from './errors.ts';
import type { GuardFleetConfig } from './guard-fleet.ts';
import type { GuardCallOptions } from './guard.ts';
import type { InstallationIndexOptions, InstallationIndexStatus } from './installation-index.ts';
import type { EachformLogger } from './logger.ts';
import type { ComponentOptions } from './registry.ts';
import type { RuntimeCallFailureKind, RuntimeConfig } from './runtime-client.ts';
import type { EachformStudioOptions } from './server-handler.ts';
import type { ResolveUser } from './server-user.ts';
import type { SlotRouteOptions } from './slot-handler.ts';
import type { StorageAdapter } from './storage/adapter.ts';
import type { SubmitAuditSink } from './submit-audit.ts';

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
  /**
   * The short form of {@link resolveContext}: return the signed-in user's `{ tenantId, id, role }`
   * (or `roles`), optionally with your own user object as `host`, or `null` without a session.
   * Read it from your verified session (cookie, token) on the request; never from ids the browser
   * sends. Pass this or `resolveContext`, not both.
   */
  readonly resolveUser?: ResolveUser<THost>;
  /**
   * Turns on the Studio relay under `eachform.handler` (`<basePath>/studio/...`): tenant
   * administrators (users with the `admin` role) change the app for their organization. It reads
   * `EACHFORM_STUDIO_URL` and `EACHFORM_STUDIO_BROKER_TOKEN` (and `EACHFORM_STUDIO_CA_FILE`) and
   * answers 503 `studio_not_configured` without them. Without this option Studio paths are 404.
   */
  readonly studio?: EachformStudioOptions<THost>;
  /**
   * Where `eachform.handler` is mounted: the path its route segments start below. Default
   * `/api/eachform` (the React SDK's and Studio's default endpoints).
   */
  readonly basePath?: string;
  /** Permission catalog: scopes features can be granted, with plain-text descriptions. */
  readonly permissions?: Readonly<Record<string, { readonly description: string }>>;
  /**
   * Actor roles the host describes for feature authoring (ADR-0023), by the role name its
   * sessions assert (`actor.roles`), with what each means. Published in the Capability Catalog
   * as the vocabulary of page audiences and declared capability roles; descriptive only.
   */
  readonly roles?: Readonly<Record<string, { readonly description: string }>>;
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
  /**
   * Named runtime instances for mandatory guards (ADR-0021): `evaluateGuard(..., { member })`
   * evaluates on one of them and returns its evaluation receipt; `attestGuardReadiness` asks one
   * for its readiness. `guardFleetFromEnv()` reads `EACHFORM_GUARD_FLEET`.
   */
  readonly guardFleet?: GuardFleetConfig | undefined;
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

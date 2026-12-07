/**
 * Where the host-SDK conformance cases live and what they look like
 * (`protocol/fixtures/host-sdk/`, formats in its `schemas/` and README).
 */

import { readFileSync, writeFileSync } from 'node:fs';

import type { Registrations } from './registrations.ts';
import type { RuntimeAnswer } from './scripted-runtime.ts';

/** `protocol/fixtures/`. */
export const FIXTURES_URL: URL = new URL('../../../protocol/fixtures/', import.meta.url);
/** `protocol/fixtures/host-sdk/`. */
export const SUITE_URL: URL = new URL('host-sdk/', FIXTURES_URL);

/** The operation case files, in the order the README lists them. */
export const OPERATION_FILES = [
  'runtime-calls.json',
  'fail-closed.json',
  'installation-index.json',
  'handlers.json',
  'pages.json',
  'submit.json',
  'storage.json',
  'regions.json',
  'actions.json',
  'sequences.json',
  'guard-fleet.json',
] as const;

/** The Studio relay's cases (their own format: `StudioSuite` in `studio.ts`). */
export const STUDIO_FILE = 'studio.json';

/** The values case files (`values/`), by the `@eachform/protocol/values` function they check. */
export const VALUES_FILES = [
  'values/evaluate.json',
  'values/field-values.json',
  'values/stored-values.json',
  'values/order.json',
  'values/request-day.json',
  'values/dates.json',
] as const;

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the caller names the file's type
export function readJson<T>(path: string, base: URL = SUITE_URL): T {
  return JSON.parse(readFileSync(new URL(path, base), 'utf8'));
}

/** Writes `value` as 2-space JSON (the generator; `mise run fmt` then formats it). */
export function writeJson(path: string, value: unknown, base: URL = SUITE_URL): void {
  writeFileSync(new URL(path, base), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** Bytes of a protocol fixture file (path below `protocol/fixtures/`). */
export function readFixtureBytes(path: string): Uint8Array {
  return readFileSync(new URL(path, FIXTURES_URL));
}

/** A registrations document by name (`registrations/<name>.json`). */
export function registrations(name: string): Registrations {
  return readJson<Registrations>(`registrations/${name}.json`);
}

// --- contract.json ------------------------------------------------------------------------------

export interface ContractCase {
  readonly name: string;
  readonly registrations: string;
  /** Generated. `refused`: the SDK refuses the registrations (or their export). */
  readonly expect?:
    | { readonly refused: true }
    | {
        readonly contract: { readonly digest: string; readonly bundle: unknown };
        readonly catalog: { readonly digest: string; readonly catalog: unknown };
      };
}

export interface ContractSuite {
  readonly description: string;
  readonly cases: readonly ContractCase[];
}

// --- operation cases (runtime calls, fail closed, installation index, handlers) -----------------

/** The trusted context the host's session gives (what `resolveContext` returns), or none. */
export type SessionContext = {
  readonly tenantId: string;
  readonly actor: { readonly id: string; readonly roles: readonly string[] };
  readonly timeZone?: string;
} | null;

export type OperationCall =
  | {
      readonly handler: {
        readonly method: string;
        /** Path and query below the app's origin, e.g. `/api/eachform/slots`. */
        readonly path: string;
        readonly headers: Readonly<Record<string, string>>;
        readonly json?: unknown;
        readonly text?: string;
      };
    }
  | {
      readonly guard: {
        readonly hook: string;
        readonly input: unknown;
        readonly traceId?: string;
        /** Evaluate on this guard fleet member instead of the runtime. */
        readonly member?: string;
        /** Cancel the evaluation `before` it starts, or `during` its runtime call. */
        readonly cancel?: 'before' | 'during';
      };
    }
  | {
      /** A host action invoked from host code (`invoke`), with the case's context. */
      readonly invokeAction: {
        readonly action: string;
        readonly input: unknown;
        readonly idempotencyKey: string;
        readonly traceId?: string;
      };
    }
  | {
      readonly sweepActionResults: { readonly tenantId: string; readonly maxPages?: number };
    }
  | {
      readonly attestGuardReadiness: {
        readonly member: string;
        readonly tenant: string;
        readonly hook: string;
        readonly challenge: string;
      };
    }
  | { readonly openGuardAttestation: { readonly member: string; readonly token: string } }
  | { readonly health: Readonly<Record<string, never>> }
  | { readonly refreshInstallationIndex: Readonly<Record<string, never>> }
  | {
      /** `resolvePage` (a server-rendered page) with the case's context. */
      readonly resolvePage: {
        readonly surface: string;
        readonly path?: string | readonly string[];
        readonly slug?: string;
        readonly pageContext?: Readonly<Record<string, unknown>>;
      };
    }
  | { readonly listNavigation: { readonly surface?: string } }
  | {
      readonly resolveRegion: {
        readonly region: string;
        readonly context: Readonly<Record<string, unknown>>;
      };
    }
  | { readonly resolveNavigation: { readonly menu?: string; readonly preview?: boolean } };

/**
 * One stored entry of the feature storage adapter: its version and its value, as JSON when the
 * value is the UTF-8 JSON text of an object (records, counts, the schema registry) and as text
 * otherwise (index entries hold the record id).
 */
export type StoreEntry =
  | { readonly version: number; readonly json: Readonly<Record<string, unknown>> }
  | { readonly version: number; readonly text: string };

/** The adapter's entries by key. */
export type StoreState = Readonly<Record<string, StoreEntry>>;

export interface ExpectedRequest {
  readonly method: string;
  readonly path: string;
  /** Headers the request carries with these values; no other `x-eachform-*` header. */
  readonly headers: Readonly<Record<string, string>>;
  /** The body as JSON; the bytes sent are its RFC 8785 canonical form. Absent: no body. */
  readonly json?: unknown;
  /** The exact body, for a body that is not the canonical form of `json` (a readiness request). */
  readonly text?: string;
  /** The request signature with the suite's `signatureVector` values in place of the fresh ones. */
  readonly signature?: string;
}

export interface OperationExpect {
  readonly runtimeRequests: readonly ExpectedRequest[];
  readonly response?: {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly json: unknown;
  };
  readonly decision?: unknown;
  readonly health?: unknown;
  readonly refresh?: unknown;
  /** What a server-side call (`resolvePage`, `listNavigation`, ...) returned, as JSON. */
  readonly result?: unknown;
  /** Every entry of the storage adapter after the call (cases with a `store`). */
  readonly store?: StoreState;
  /** The `submit-audit-event`s the host's sink received, in order (cases with a `store`). */
  readonly audit?: readonly unknown[];
  /** The `action-audit-event`s the host's `onAudit` received, in order (cases with a `store`). */
  readonly actionAudit?: readonly unknown[];
}

export interface OperationCase {
  readonly name: string;
  readonly registrations: string;
  readonly context: SessionContext;
  /** Opt in to the signed installation index (outage bypass). */
  readonly installationIndex?: {
    /** Trust root: `<file below protocol/fixtures/>#<key>` of a `trustRoots` map. */
    readonly trustRoot: string;
    readonly environmentId: string;
    /** The index clock (RFC 3339). */
    readonly now: string;
  };
  /**
   * Turns on feature storage: an in-memory adapter holding these entries (each written as often
   * as its version says), and a submit audit sink. Absent: no storage, no sink.
   */
  readonly store?: StoreState;
  /**
   * `path`: the runtime requests are compared sorted by path (for a call that sends several at
   * once). Default `arrival`.
   */
  readonly requestOrder?: 'arrival' | 'path';
  /** Guard fleet members, each a runtime connection to the scripted runtime with the suite key. */
  readonly guardFleet?: readonly string[];
  /** Turns on the runtime warm-up probe at start (default off). */
  readonly warmUp?: boolean;
  readonly runtime: readonly RuntimeAnswer[];
  readonly call: OperationCall;
  /** Generated. */
  readonly expect?: OperationExpect;
}

export interface OperationSuite {
  readonly description: string;
  /** Runner settings shared by every case of the file. */
  readonly server: {
    readonly runtime: { readonly keyId: string; readonly secret: string };
    readonly allowedOrigins: readonly string[];
  };
  /** Fixed values for each request's `signature` (see {@link ExpectedRequest.signature}). */
  readonly signatureVector: {
    readonly timestamp: number;
    readonly nonce: string;
    readonly traceId: string;
  };
  readonly cases: readonly OperationCase[];
}

// --- values -------------------------------------------------------------------------------------

export interface ValuesSuite {
  readonly description: string;
  readonly function: string;
  readonly cases: readonly (Readonly<Record<string, unknown>> & { readonly name: string })[];
}

/**
 * The journal of action sequences (ADR-0018): one entry per execution of a page form's `steps`,
 * in the server's feature storage under the reserved system keys
 * `eachform/v1/<app>/<env>/<tenant>/_sys/sequences/<feature>/<execution>` (`storage/keys.ts`), so
 * it is durable, tenant- and feature-scoped and can never collide with feature records. Written
 * with compare-and-set only.
 *
 * The journal records what is known about each step (`succeeded`, `failed`, `unknown`,
 * `pending`), the record version a transition wrote, the idempotency key an action step used, and
 * a lease while an attempt runs. It is the source of the answer, not of idempotency: a transition
 * carries an attempt tag derived from (execution, step) on the record it writes, and an action
 * step runs under an idempotency key derived from (execution, step, input) in the action
 * idempotency store, so even when a journal write is lost, a retry of the same execution finds
 * each step's effect instead of repeating it.
 *
 * Entries are kept {@link JOURNAL_TTL_MS}; after that an entry counts as absent (taken over by a
 * new attempt with the same key). There is no sweep yet (tentative, ADR-0018).
 */

import { canonicalBytes } from '@eachform/protocol';

import { isJsonObject } from './json-data.ts';
import type { StorageAdapter } from './storage/adapter.ts';
import { systemKey } from './storage/keys.ts';
import type { KeyScope } from './storage/keys.ts';

/** How long a journal entry is kept (30 days). */
export const JOURNAL_TTL_MS: number = 30 * 24 * 60 * 60 * 1000;
/** How long one attempt holds its execution (longer than four actions at their 60 s maximum). */
export const JOURNAL_LEASE_MS: number = 5 * 60 * 1000;

/** What is known about one step. */
export type StepState = 'succeeded' | 'failed' | 'unknown' | 'pending';

export interface JournalStep {
  readonly id: string;
  readonly kind: 'transition' | 'action';
  readonly state: StepState;
  /** Why it failed or is unknown (a problem code). */
  readonly code?: string;
  /** Transition: the record version it wrote. */
  readonly version?: number;
  /** Action: the idempotency key it ran (or runs) under. */
  readonly key?: string;
}

export interface Journal {
  readonly actorId: string;
  /** Page id and form id: what the execution submitted. */
  readonly page: string;
  readonly form: string;
  /** Digest of the execution's normalized input (values, expected version, records, context). */
  readonly inputDigest: string;
  /** Unix ms until which an attempt holds the execution; `0` when none runs. */
  readonly leaseUntil: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly steps: readonly JournalStep[];
}

/** Where one execution's entry lives. */
export interface JournalScope {
  readonly tenantId: string;
  readonly feature: string;
  readonly execution: string;
}

export interface JournalPort {
  /**
   * The entry and its version, or `null`. An entry past `expiresAt` counts as absent: the caller
   * takes it over by writing at its version.
   */
  read(scope: JournalScope): Promise<{ journal: Journal; version: number } | null>;
  /**
   * Writes `journal` if the entry is still at `expectedVersion` (`null`: absent). The new
   * version, or `undefined` when it changed meanwhile.
   */
  write(
    scope: JournalScope,
    journal: Journal,
    expectedVersion: number | null,
  ): Promise<number | undefined>;
  /** Deletes the entry if still at `version` (an execution that changed nothing). */
  remove(scope: JournalScope, version: number): Promise<void>;
}

/** The storage namespace of sequence journals. */
const NAMESPACE = 'sequences';

const decoder = new TextDecoder('utf-8', { fatal: true });

const STATES = new Set<unknown>(['succeeded', 'failed', 'unknown', 'pending']);

function decodeStep(value: unknown): JournalStep | undefined {
  if (!isJsonObject(value)) return undefined;
  const { id, kind, state, code, version, key } = value;
  if (typeof id !== 'string' || (kind !== 'transition' && kind !== 'action')) return undefined;
  if (!STATES.has(state)) return undefined;
  return {
    id,
    kind,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked against STATES
    state: state as StepState,
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof version === 'number' ? { version } : {}),
    ...(typeof key === 'string' ? { key } : {}),
  };
}

/** @throws {Error} when the stored entry is not what the SDK wrote */
function decode(bytes: Uint8Array): Journal {
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new Error('stored sequence journal is not JSON');
  }
  const steps = isJsonObject(value) && Array.isArray(value['steps']) ? value['steps'] : undefined;
  const decoded = steps?.map(decodeStep);
  if (
    !isJsonObject(value) ||
    decoded === undefined ||
    decoded.some((step) => step === undefined) ||
    typeof value['actorId'] !== 'string' ||
    typeof value['page'] !== 'string' ||
    typeof value['form'] !== 'string' ||
    typeof value['inputDigest'] !== 'string' ||
    typeof value['leaseUntil'] !== 'number' ||
    typeof value['createdAt'] !== 'number' ||
    typeof value['expiresAt'] !== 'number'
  ) {
    throw new Error('stored sequence journal is malformed');
  }
  return {
    actorId: value['actorId'],
    page: value['page'],
    form: value['form'],
    inputDigest: value['inputDigest'],
    leaseUntil: value['leaseUntil'],
    createdAt: value['createdAt'],
    expiresAt: value['expiresAt'],
    steps: decoded.filter((step): step is JournalStep => step !== undefined),
  };
}

/** Sequence journals on the server's storage adapter, scoped to its app and environment. */
export function storageJournalPort(adapter: StorageAdapter, keyScope: KeyScope): JournalPort {
  const keyOf = (scope: JournalScope): string =>
    systemKey(keyScope, scope.tenantId, NAMESPACE, [scope.feature, scope.execution]);
  return {
    async read(scope) {
      const stored = await adapter.get(keyOf(scope));
      return stored === null ? null : { journal: decode(stored.value), version: stored.version };
    },
    async write(scope, journal, expectedVersion) {
      const result = await adapter.commit([
        { key: keyOf(scope), value: canonicalBytes(journal), expectedVersion },
      ]);
      return result.ok ? result.versions[0] : undefined;
    },
    async remove(scope, version) {
      await adapter.commit([{ key: keyOf(scope), value: null, expectedVersion: version }]);
    },
  };
}

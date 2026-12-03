/**
 * Action idempotency entries in feature storage (spec §4.5): the result of one action call per
 * (app, environment, tenant, action, key), kept 24 h, so a replayed key returns the stored result
 * without running the action again.
 *
 * Entries live under the storage layer's reserved system keys,
 * `adaptive/v1/<app>/<env>/<tenant>/_sys/actions/<action>/<key>` (`storage/keys.ts`), so they can
 * never collide with feature records, and every segment is escaped there like any other key.
 * Tenant and actor come from the trusted context only.
 *
 * **States.** `pending` while `run` may be running (a lease: the action's deadline plus a margin),
 * `completed` with the stored output, `unknown` when `run` may have committed its effect but its
 * result could not be stored (WP-P2R finding 3). A pending entry whose lease ran out is unknown
 * too: the process that held it may have committed the effect before it died. Neither ever falls
 * back to "absent" while it is retained, so one key never runs the action twice.
 *
 * **Retention and cleanup (WP-P2R finding 4).** Completed and unknown entries are retained 24 h
 * ({@link IDEMPOTENCY_TTL_MS}), a pending one 24 h after its lease. After that an entry counts as
 * absent: it is taken over when its key returns (lazy deletion) and deleted by a bounded sweep of
 * the tenant's entries, which runs with new claims (at most once per tenant per minute and process,
 * one page) and on demand ({@link IdempotencyPort.sweep}). Every tenant's live entries are counted
 * (one counter per tenant, changed in the same atomic commit as the entry) against a quota: a new
 * key beyond it is refused ({@link QuotaExceededError}) after a sweep could not make room.
 */

/* oxlint-disable no-await-in-loop -- retry loops: each attempt re-reads what the previous one
   found changed, so attempts cannot run in parallel. */

import { canonicalBytes } from '@adaptive/protocol';

import { isJsonObject } from './json-data.ts';
import type { JsonValue } from './json-data.ts';
import { MAX_COMMIT_OPS } from './storage/adapter.ts';
import type { CommitOp, StorageAdapter, StoredEntry } from './storage/adapter.ts';
import { systemKey, systemPrefix } from './storage/keys.ts';
import type { KeyScope } from './storage/keys.ts';

/** How long a completed or unknown entry is kept (and a pending one after its lease). */
export const IDEMPOTENCY_TTL_MS: number = 24 * 60 * 60 * 1000;
/** Default most live entries per tenant ({@link IdempotencyOptions.maxEntriesPerTenant}). */
export const DEFAULT_MAX_ENTRIES_PER_TENANT = 100_000;
/** Entries one sweep page looks at. */
export const SWEEP_PAGE = 64;
/** Pages a claim at the quota sweeps at most before it refuses. */
const QUOTA_SWEEP_PAGES = 16;
/** A claim sweeps its tenant at most this often per process. */
const SWEEP_INTERVAL_MS = 60_000;
/** Tenants whose sweep position and time a process remembers. */
const MAX_TRACKED_TENANTS = 10_000;

/** Whose entry: the tenant (from `resolveContext`), the action and the caller's key. */
export interface IdempotencyScope {
  readonly tenantId: string;
  readonly action: string;
  readonly key: string;
}

/** An idempotency entry as stored (JSON). */
export interface IdempotencyEntry {
  readonly state: 'pending' | 'completed' | 'unknown';
  readonly actorId: string;
  readonly inputDigest: string;
  /**
   * Unix ms. `pending`: the end of the lease (after it the entry is `unknown`); `completed` and
   * `unknown`: the end of retention.
   */
  readonly expiresAt: number;
  readonly output?: JsonValue;
}

/** The end of an entry's retention: after it, the entry counts as absent. */
export function retainedUntil(entry: IdempotencyEntry): number {
  return entry.state === 'pending' ? entry.expiresAt + IDEMPOTENCY_TTL_MS : entry.expiresAt;
}

/** An entry's state at `now`: a pending entry past its lease is `unknown`. */
export function stateAt(entry: IdempotencyEntry, now: number): IdempotencyEntry['state'] {
  return entry.state === 'pending' && entry.expiresAt <= now ? 'unknown' : entry.state;
}

export type ClaimResult =
  | { readonly state: 'claimed'; readonly version: number }
  | { readonly state: 'existing'; readonly entry: IdempotencyEntry };

/** Result of one {@link IdempotencyPort.sweep} page. */
export interface SweepResult {
  /** Entries deleted. */
  readonly deleted: number;
  /** Entries looked at. */
  readonly scanned: number;
  /** `true` when this page reached the end of the tenant's entries (the next starts over). */
  readonly wrapped: boolean;
}

export interface IdempotencyPort {
  /**
   * Returns the retained entry for `scope`, or claims the key with `pending` (compare-and-set, so
   * of two concurrent callers exactly one claims it). An entry past its retention counts as
   * absent and is taken over.
   *
   * @throws {QuotaExceededError} when the tenant holds its quota of live entries
   */
  claim(scope: IdempotencyScope, pending: IdempotencyEntry, now: number): Promise<ClaimResult>;
  /**
   * Replaces the claimed entry (version from {@link claim}) with its final state (`completed` or
   * `unknown`); `false` if it changed meanwhile.
   */
  complete(scope: IdempotencyScope, version: number, entry: IdempotencyEntry): Promise<boolean>;
  /** Deletes the claimed entry so the key can be used again (a definite failure). */
  release(scope: IdempotencyScope, version: number): Promise<void>;
  /**
   * Deletes up to one page of the tenant's entries past their retention, continuing where the
   * last page of this process stopped (or from the first entry with `restart`).
   */
  sweep(tenantId: string, now: number, restart?: boolean): Promise<SweepResult>;
}

/** Thrown when a stored entry is not what the SDK wrote (corruption or a foreign writer). */
export class StoredEntryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoredEntryError';
  }
}

/** Thrown by {@link IdempotencyPort.claim} when the tenant's live entries are at their quota. */
export class QuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaExceededError';
  }
}

/** The storage namespace of action results. */
export const ACTIONS_NAMESPACE = 'actions';
/** The storage namespace of each tenant's live entry count. */
const COUNT_NAMESPACE = 'action-count';

/** The system key of one entry. */
export function idempotencyKey(keyScope: KeyScope, scope: IdempotencyScope): string {
  return systemKey(keyScope, scope.tenantId, ACTIONS_NAMESPACE, [scope.action, scope.key]);
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();

function decodeEntry(bytes: Uint8Array): IdempotencyEntry {
  let entry: unknown;
  try {
    entry = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new StoredEntryError('stored idempotency entry is not JSON');
  }
  if (
    !isJsonObject(entry) ||
    (entry['state'] !== 'pending' &&
      entry['state'] !== 'completed' &&
      entry['state'] !== 'unknown') ||
    typeof entry['actorId'] !== 'string' ||
    typeof entry['inputDigest'] !== 'string' ||
    typeof entry['expiresAt'] !== 'number'
  ) {
    throw new StoredEntryError('stored idempotency entry is malformed');
  }
  return {
    state: entry['state'],
    actorId: entry['actorId'],
    inputDigest: entry['inputDigest'],
    expiresAt: entry['expiresAt'],
    ...(entry['output'] === undefined ? {} : { output: entry['output'] }),
  };
}

function parseCount(entry: StoredEntry | null): number {
  if (!entry) return 0;
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(entry.value));
  } catch {
    throw new StoredEntryError('stored action count is not JSON');
  }
  const count = isJsonObject(value) ? value['count'] : undefined;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    throw new StoredEntryError('stored action count is malformed');
  }
  return count;
}

/** The op that sets the tenant's count (deleting it at zero, so idle tenants leave nothing). */
function countOp(key: string, current: StoredEntry | null, count: number): CommitOp {
  return {
    key,
    value: count === 0 ? null : encoder.encode(JSON.stringify({ count })),
    expectedVersion: current?.version ?? null,
  };
}

/** Attempts of a claim or a count change against concurrent writers before giving up. */
const ATTEMPTS = 20;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Random backoff that grows with the attempt, at most 50 ms. */
function backoff(attempt: number): Promise<void> {
  return attempt === 0 ? Promise.resolve() : sleep(Math.random() * Math.min(2 ** attempt, 50));
}

/** Options of {@link storageIdempotencyPort}. */
export interface IdempotencyOptions {
  /** Most live entries per tenant, 1 to 10 000 000. Default {@link DEFAULT_MAX_ENTRIES_PER_TENANT}. */
  readonly maxEntriesPerTenant?: number;
}

/** Idempotency entries on the server's storage adapter, scoped to its app and environment. */
export function storageIdempotencyPort(
  adapter: StorageAdapter,
  keyScope: KeyScope,
  options: IdempotencyOptions = {},
): IdempotencyPort {
  const quota = options.maxEntriesPerTenant ?? DEFAULT_MAX_ENTRIES_PER_TENANT;
  /** Per tenant: where the next sweep page starts, and when the last claim-time sweep ran. */
  const sweeps = new Map<string, { after: string | undefined; at: number }>();
  const countKey = (tenantId: string) => systemKey(keyScope, tenantId, COUNT_NAMESPACE, ['n']);

  const track = (tenantId: string): { after: string | undefined; at: number } => {
    let state = sweeps.get(tenantId);
    if (!state) {
      // Bounded: the tenant tracked longest goes first.
      if (sweeps.size >= MAX_TRACKED_TENANTS) {
        const oldest = sweeps.keys().next();
        if (!oldest.done) sweeps.delete(oldest.value);
      }
      state = { after: undefined, at: Number.NEGATIVE_INFINITY };
      sweeps.set(tenantId, state);
    }
    return state;
  };

  /** Deletes `items` (each still at its scanned version) and lowers the count by as many. */
  const remove = async (tenantId: string, items: readonly (StoredEntry & { key: string })[]) => {
    let pending = [...items];
    let deleted = 0;
    for (let attempt = 0; attempt < ATTEMPTS && pending.length > 0; attempt += 1) {
      await backoff(attempt);
      const batch = pending.slice(0, MAX_COMMIT_OPS - 1);
      const counter = await adapter.get(countKey(tenantId));
      const count = parseCount(counter);
      const result = await adapter.commit([
        ...batch.map((item) => ({ key: item.key, value: null, expectedVersion: item.version })),
        countOp(countKey(tenantId), counter, Math.max(0, count - batch.length)),
      ]);
      if (result.ok) {
        deleted += batch.length;
        pending = pending.slice(batch.length);
      } else if (result.conflictIndex < batch.length) {
        // That entry changed (taken over, completed): it is not ours to delete any more.
        const changed = batch[result.conflictIndex];
        pending = pending.filter((item) => item !== changed);
      }
      // Otherwise the counter moved under us: re-read it and try again.
    }
    return deleted;
  };

  const sweep = async (tenantId: string, now: number, restart = false): Promise<SweepResult> => {
    const state = track(tenantId);
    if (restart) state.after = undefined;
    const prefix = systemPrefix(keyScope, tenantId, ACTIONS_NAMESPACE);
    const page = await adapter.scan(prefix, { after: state.after, limit: SWEEP_PAGE });
    const expired = page.items.filter((item) => {
      try {
        return retainedUntil(decodeEntry(item.value)) <= now;
      } catch {
        // Not ours to judge: an operator removes a corrupt entry.
        return false;
      }
    });
    state.after = page.next === undefined ? undefined : page.items.at(-1)?.key;
    const deleted = expired.length > 0 ? await remove(tenantId, expired) : 0;
    return { deleted, scanned: page.items.length, wrapped: page.next === undefined };
  };

  return {
    async claim(scope, pending, now) {
      const key = idempotencyKey(keyScope, scope);
      const tenant = track(scope.tenantId);
      let swept = false;
      if (now - tenant.at >= SWEEP_INTERVAL_MS) {
        tenant.at = now;
        await sweep(scope.tenantId, now);
        swept = true;
      }
      for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
        await backoff(attempt);
        const stored = await adapter.get(key);
        if (stored) {
          const entry = decodeEntry(stored.value);
          if (retainedUntil(entry) > now) return { state: 'existing', entry };
          // Past retention: take it over (the tenant's count is unchanged).
          const result = await adapter.commit([
            { key, value: canonicalBytes(pending), expectedVersion: stored.version },
          ]);
          if (result.ok) return { state: 'claimed', version: claimedVersion(result.versions) };
          continue;
        }
        const counter = await adapter.get(countKey(scope.tenantId));
        const count = parseCount(counter);
        if (count >= quota) {
          // Make room once from expired entries (a bounded number of pages), then refuse.
          if (!swept) {
            swept = true;
            let deleted = 0;
            for (let page = 0; page < QUOTA_SWEEP_PAGES && deleted === 0; page += 1) {
              const result = await sweep(scope.tenantId, now);
              deleted += result.deleted;
              if (result.wrapped) break;
            }
            if (deleted > 0) continue;
          }
          throw new QuotaExceededError(
            `tenant holds ${quota} action results (maxActionResultsPerTenant)`,
          );
        }
        const result = await adapter.commit([
          { key, value: canonicalBytes(pending), expectedVersion: null },
          countOp(countKey(scope.tenantId), counter, count + 1),
        ]);
        if (result.ok) return { state: 'claimed', version: claimedVersion(result.versions) };
      }
      throw new StoredEntryError('idempotency key is contended');
    },
    async complete(scope, version, entry) {
      const result = await adapter.commit([
        {
          key: idempotencyKey(keyScope, scope),
          value: canonicalBytes(entry),
          expectedVersion: version,
        },
      ]);
      return result.ok;
    },
    async release(scope, version) {
      const key = idempotencyKey(keyScope, scope);
      const stored = await adapter.get(key);
      if (!stored || stored.version !== version) return;
      await remove(scope.tenantId, [{ ...stored, key }]);
    },
    sweep,
  };
}

function claimedVersion(versions: readonly number[]): number {
  const version = versions[0];
  if (version === undefined) throw new StoredEntryError('adapter returned no version');
  return version;
}

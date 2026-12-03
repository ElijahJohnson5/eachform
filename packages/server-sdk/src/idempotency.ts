/**
 * Action idempotency entries in feature storage (spec §4.5): the result of one action call per
 * (app, environment, tenant, action, key), kept 24 h, so a replayed key returns the stored result
 * without running the action again.
 *
 * Entries live under the storage layer's reserved system keys,
 * `adaptive/v1/<app>/<env>/<tenant>/_sys/actions/<action>/<key>` (`storage/keys.ts`), so they can
 * never collide with feature records, and every segment is escaped there like any other key.
 * Tenant and actor come from the trusted context only.
 */

import { canonicalBytes } from '@adaptive/protocol';

import { isJsonObject } from './json-data.ts';
import type { JsonValue } from './json-data.ts';
import type { StorageAdapter } from './storage/adapter.ts';
import { systemKey } from './storage/keys.ts';
import type { KeyScope } from './storage/keys.ts';

/** Whose entry: the tenant (from `resolveContext`), the action and the caller's key. */
export interface IdempotencyScope {
  readonly tenantId: string;
  readonly action: string;
  readonly key: string;
}

/** An idempotency entry as stored (JSON). */
export interface IdempotencyEntry {
  readonly state: 'pending' | 'completed';
  readonly actorId: string;
  readonly inputDigest: string;
  /** Unix ms; a pending entry is a lease, a completed one is kept for 24 h. */
  readonly expiresAt: number;
  readonly output?: JsonValue;
}

export type ClaimResult =
  | { readonly state: 'claimed'; readonly version: number }
  | { readonly state: 'existing'; readonly entry: IdempotencyEntry };

export interface IdempotencyPort {
  /**
   * Returns the live entry for `scope`, or claims the key with `pending` (compare-and-set, so of
   * two concurrent callers exactly one claims it). An expired entry counts as absent.
   */
  claim(scope: IdempotencyScope, pending: IdempotencyEntry, now: number): Promise<ClaimResult>;
  /** Replaces the claimed entry (version from {@link claim}); `false` if it changed meanwhile. */
  complete(scope: IdempotencyScope, version: number, entry: IdempotencyEntry): Promise<boolean>;
  /** Deletes the claimed entry so the key can be used again (a definite failure). */
  release(scope: IdempotencyScope, version: number): Promise<void>;
}

/** Thrown when a stored entry is not what the SDK wrote (corruption or a foreign writer). */
export class StoredEntryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoredEntryError';
  }
}

/** The storage namespace of action results. */
export const ACTIONS_NAMESPACE = 'actions';

/** The system key of one entry. */
export function idempotencyKey(keyScope: KeyScope, scope: IdempotencyScope): string {
  return systemKey(keyScope, scope.tenantId, ACTIONS_NAMESPACE, [scope.action, scope.key]);
}

const decoder = new TextDecoder('utf-8', { fatal: true });

function decodeEntry(bytes: Uint8Array): IdempotencyEntry {
  let entry: unknown;
  try {
    entry = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new StoredEntryError('stored idempotency entry is not JSON');
  }
  if (
    !isJsonObject(entry) ||
    (entry['state'] !== 'pending' && entry['state'] !== 'completed') ||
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

/** Attempts to claim a key before giving up (each lost race re-reads the winner's entry). */
const CLAIM_ATTEMPTS = 3;

/** Idempotency entries on the server's storage adapter, scoped to its app and environment. */
export function storageIdempotencyPort(
  adapter: StorageAdapter,
  keyScope: KeyScope,
): IdempotencyPort {
  return {
    async claim(scope, pending, now) {
      const key = idempotencyKey(keyScope, scope);
      for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
        // oxlint-disable-next-line no-await-in-loop -- each retry re-reads the winner's entry
        const stored = await adapter.get(key);
        let expectedVersion: number | null = null;
        if (stored) {
          const entry = decodeEntry(stored.value);
          if (entry.expiresAt > now) return { state: 'existing', entry };
          expectedVersion = stored.version; // expired: take it over
        }
        // oxlint-disable-next-line no-await-in-loop -- see above
        const result = await adapter.commit([
          { key, value: canonicalBytes(pending), expectedVersion },
        ]);
        if (result.ok) {
          const version = result.versions[0];
          if (version === undefined) throw new StoredEntryError('adapter returned no version');
          return { state: 'claimed', version };
        }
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
      await adapter.commit([
        { key: idempotencyKey(keyScope, scope), value: null, expectedVersion: version },
      ]);
    },
  };
}

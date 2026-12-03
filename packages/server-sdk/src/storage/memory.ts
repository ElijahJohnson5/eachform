/**
 * `@adaptive/server/storage/memory`: an in-process storage adapter for tests and demos. Data lives
 * in one JavaScript `Map` and is gone when the process exits; never use it in production.
 */

import {
  assertCommitOps,
  assertKey,
  assertScan,
  compareKeys,
  prefixUpperBound,
} from './adapter.ts';
import type {
  CommitOp,
  CommitResult,
  ScanOptions,
  ScanPage,
  StorageAdapter,
  StoredEntry,
} from './adapter.ts';

/** The in-memory adapter, with a test helper to inspect what it holds. */
export interface MemoryStore extends StorageAdapter {
  /** Every key, in scan order. For tests. */
  keys(): string[];
}

/**
 * Creates an in-memory adapter. Operations are atomic because JavaScript runs them to completion
 * on one thread; each one still resolves asynchronously, like a real backend.
 */
export function memoryStore(): MemoryStore {
  const entries = new Map<string, { value: Uint8Array; version: number }>();
  /** Keys in code-point order, kept sorted on insert and delete. */
  const sorted: string[] = [];

  /** Index of the first key ≥ `key`. */
  const lowerBound = (key: string): number => {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compareKeys(sorted[middle] ?? '', key) < 0) low = middle + 1;
      else high = middle;
    }
    return low;
  };

  const apply = (op: CommitOp, current: StoredEntry | undefined): number => {
    if (op.value === null) {
      if (current) {
        entries.delete(op.key);
        sorted.splice(lowerBound(op.key), 1);
      }
      return 0;
    }
    const version = (current?.version ?? 0) + 1;
    if (!current) sorted.splice(lowerBound(op.key), 0, op.key);
    entries.set(op.key, { value: op.value.slice(), version });
    return version;
  };

  return {
    get(key: string): Promise<StoredEntry | null> {
      return Promise.resolve().then(() => {
        assertKey(key);
        const entry = entries.get(key);
        return entry ? { value: entry.value.slice(), version: entry.version } : null;
      });
    },

    commit(ops: readonly CommitOp[]): Promise<CommitResult> {
      return Promise.resolve().then((): CommitResult => {
        assertCommitOps(ops);
        for (const [index, op] of ops.entries()) {
          const current = entries.get(op.key);
          if ((current?.version ?? null) !== op.expectedVersion) {
            return { ok: false, conflictIndex: index };
          }
        }
        const versions = ops.map((op) => apply(op, entries.get(op.key)));
        return { ok: true, versions };
      });
    },

    scan(prefix: string, options: ScanOptions): Promise<ScanPage> {
      return Promise.resolve().then((): ScanPage => {
        assertScan(prefix, options);
        const upper = prefixUpperBound(prefix);
        const start =
          options.after !== undefined && compareKeys(options.after, prefix) >= 0
            ? lowerBound(options.after)
            : lowerBound(prefix);
        const items: (StoredEntry & { key: string })[] = [];
        let index = start;
        if (options.after !== undefined && sorted[index] === options.after) index += 1;
        for (; index < sorted.length; index += 1) {
          const key = sorted[index] ?? '';
          if (upper !== undefined && compareKeys(key, upper) >= 0) break;
          if (items.length === options.limit) {
            return { items, next: items.at(-1)?.key ?? key };
          }
          const entry = entries.get(key);
          if (entry) items.push({ key, value: entry.value.slice(), version: entry.version });
        }
        return { items };
      });
    },

    keys(): string[] {
      return [...sorted];
    },
  };
}

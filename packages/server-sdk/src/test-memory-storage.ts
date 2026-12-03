/**
 * Test-only in-memory {@link StorageAdapter} for this package's own tests (P2-S ships the real
 * in-memory adapter and the conformance suite). Not exported from the package.
 */

import type { StorageAdapter } from './phase2-draft.ts';

export interface MemoryStorage extends StorageAdapter {
  /** Every key and its decoded JSON value, for assertions. */
  dump(): Map<string, unknown>;
  /** Makes the next `get`/`commit` throw (a storage outage). */
  failNext: 'get' | 'commit' | undefined;
  readonly commits: number;
}

export function memoryStorage(): MemoryStorage {
  const entries = new Map<string, { value: Uint8Array; version: number }>();
  let commits = 0;
  const storage: MemoryStorage = {
    failNext: undefined,
    get commits() {
      return commits;
    },
    get(key) {
      if (storage.failNext === 'get') {
        storage.failNext = undefined;
        return Promise.reject(new Error('storage down'));
      }
      const entry = entries.get(key);
      return Promise.resolve(entry ? { value: entry.value.slice(), version: entry.version } : null);
    },
    commit(ops) {
      if (storage.failNext === 'commit') {
        storage.failNext = undefined;
        return Promise.reject(new Error('storage down'));
      }
      for (const [index, op] of ops.entries()) {
        const current = entries.get(op.key);
        const ok = op.expectedVersion === null ? !current : current?.version === op.expectedVersion;
        if (!ok) return Promise.resolve({ ok: false as const, conflictIndex: index });
      }
      commits += 1;
      const versions = ops.map((op) => {
        const next = (entries.get(op.key)?.version ?? 0) + 1;
        if (op.value === null) entries.delete(op.key);
        else entries.set(op.key, { value: op.value.slice(), version: next });
        return next;
      });
      return Promise.resolve({ ok: true as const, versions });
    },
    scan(prefix, opts) {
      const keys = [...entries.keys()]
        .filter((key) => key.startsWith(prefix) && (opts.after === undefined || key > opts.after))
        .toSorted();
      const page = keys.slice(0, opts.limit);
      const items = page.map((key) => {
        const entry = entries.get(key);
        if (!entry) throw new Error('vanished');
        return { key, value: entry.value.slice(), version: entry.version };
      });
      const last = page.at(-1);
      return Promise.resolve(
        keys.length > page.length && last !== undefined ? { items, next: last } : { items },
      );
    },
    dump() {
      const decoder = new TextDecoder();
      return new Map(
        [...entries].map(([key, entry]) => [key, JSON.parse(decoder.decode(entry.value))]),
      );
    },
  };
  return storage;
}

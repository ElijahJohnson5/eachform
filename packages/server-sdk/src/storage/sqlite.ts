/**
 * `@adaptive/server/storage/sqlite`: feature storage in a SQLite file through Node's built-in
 * `node:sqlite` (no dependency).
 *
 * **Single node.** A SQLite file lives on one machine: every process that serves the app must
 * open the same local file, so this adapter suits one-server deployments, development and
 * tests, not replicas on several hosts. Several processes on the same host are fine (WAL,
 * `BEGIN IMMEDIATE` and a busy timeout serialize their writes). Network file systems are not:
 * SQLite's locking is unreliable on them.
 *
 * Durability: the database runs in WAL mode with `synchronous = FULL`, so a committed batch
 * survives a process crash and a power loss. Back the file up like any other database file
 * (`VACUUM INTO` or the `node:sqlite` `backup()` function), not by copying it while it is open.
 */

import { DatabaseSync } from 'node:sqlite';

import {
  assertCommitOps,
  assertKey,
  assertScan,
  compareKeys,
  isRecord,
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

/** Options of {@link sqliteStore}. */
export type SqliteStoreOptions = (
  | {
      /** File to open (created if missing). The adapter owns the connection; `close()` it. */
      readonly path: string;
      readonly database?: undefined;
    }
  | {
      /**
       * An open database. The caller owns it; the adapter sets WAL mode, `synchronous = FULL`
       * and a busy timeout on it.
       */
      readonly database: DatabaseSync;
      readonly path?: undefined;
    }
) & {
  /** Table name (`^[a-z_][a-z0-9_]{0,62}$`). Default `adaptive_storage`. */
  readonly table?: string;
  /** How long a write waits for another process's lock, in ms. Default 5000. */
  readonly busyTimeoutMs?: number;
};

/** The SQLite adapter. */
export interface SqliteStore extends StorageAdapter {
  /** Closes the database if the adapter opened it (`path`); a no-op for a passed `database`. */
  close(): void;
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

interface Row {
  key: string;
  value: Uint8Array;
  version: number;
}

function toRow(row: unknown): Row {
  if (!isRecord(row)) throw new TypeError('unexpected row shape in the storage table');
  const { key, value, version } = row;
  if (typeof key !== 'string' || !(value instanceof Uint8Array) || typeof version !== 'number') {
    throw new TypeError('unexpected row shape in the storage table');
  }
  return { key, value, version };
}

/**
 * SQL that creates the storage table: `key` TEXT (BINARY collation, so keys sort by UTF-8
 * bytes), `value` BLOB, `version` INTEGER. {@link sqliteStore} runs it on open.
 */
export function sqliteStorageSql(table = 'adaptive_storage'): string {
  if (!IDENTIFIER.test(table)) throw new TypeError(`table must match ${IDENTIFIER.source}`);
  return `CREATE TABLE IF NOT EXISTS "${table}" (
  key TEXT NOT NULL PRIMARY KEY COLLATE BINARY,
  value BLOB NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1)
) STRICT;`;
}

/** Opens (or adopts) a SQLite database as a storage adapter. */
export function sqliteStore(options: SqliteStoreOptions): SqliteStore {
  const table = options.table ?? 'adaptive_storage';
  const ddl = sqliteStorageSql(table);
  const owned = options.database === undefined;
  const db = options.database ?? new DatabaseSync(options.path);
  const busyTimeout = options.busyTimeoutMs ?? 5000;
  if (!Number.isInteger(busyTimeout) || busyTimeout < 0) {
    throw new TypeError('busyTimeoutMs must be a non-negative integer');
  }
  db.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec(ddl);

  const name = `"${table}"`;
  const selectOne = db.prepare(`SELECT key, value, version FROM ${name} WHERE key = ?`);
  const insert = db.prepare(`INSERT INTO ${name} (key, value, version) VALUES (?, ?, ?)`);
  const update = db.prepare(`UPDATE ${name} SET value = ?, version = ? WHERE key = ?`);
  const remove = db.prepare(`DELETE FROM ${name} WHERE key = ?`);
  const scans = {
    from: db.prepare(`SELECT key, value, version FROM ${name} WHERE key >= ? ORDER BY key LIMIT ?`),
    fromTo: db.prepare(
      `SELECT key, value, version FROM ${name} WHERE key >= ? AND key < ? ORDER BY key LIMIT ?`,
    ),
    after: db.prepare(`SELECT key, value, version FROM ${name} WHERE key > ? ORDER BY key LIMIT ?`),
    afterTo: db.prepare(
      `SELECT key, value, version FROM ${name} WHERE key > ? AND key < ? ORDER BY key LIMIT ?`,
    ),
  };

  const versionOf = (key: string): number | null => {
    const row = selectOne.get(key);
    return row === undefined ? null : toRow(row).version;
  };

  const commitSync = (ops: readonly CommitOp[]): CommitResult => {
    // IMMEDIATE takes the write lock up front, so the checks below cannot go stale.
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const [index, op] of ops.entries()) {
        if (versionOf(op.key) !== op.expectedVersion) {
          db.exec('ROLLBACK');
          return { ok: false, conflictIndex: index };
        }
      }
      const versions = ops.map((op): number => {
        if (op.value === null) {
          remove.run(op.key);
          return 0;
        }
        if (op.expectedVersion === null) {
          insert.run(op.key, op.value, 1);
          return 1;
        }
        const version = op.expectedVersion + 1;
        update.run(op.value, version, op.key);
        return version;
      });
      db.exec('COMMIT');
      return { ok: true, versions };
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  };

  return {
    get(key: string): Promise<StoredEntry | null> {
      return Promise.resolve().then(() => {
        assertKey(key);
        const row = selectOne.get(key);
        if (row === undefined) return null;
        const { value, version } = toRow(row);
        return { value, version };
      });
    },

    commit(ops: readonly CommitOp[]): Promise<CommitResult> {
      return Promise.resolve().then(() => {
        assertCommitOps(ops);
        return commitSync(ops);
      });
    },

    scan(prefix: string, scanOptions: ScanOptions): Promise<ScanPage> {
      return Promise.resolve().then((): ScanPage => {
        assertScan(prefix, scanOptions);
        const upper = prefixUpperBound(prefix);
        const take = scanOptions.limit + 1;
        const useAfter =
          scanOptions.after !== undefined && compareKeys(scanOptions.after, prefix) >= 0;
        let rows: unknown[];
        if (useAfter) {
          rows =
            upper === undefined
              ? scans.after.all(scanOptions.after ?? '', take)
              : scans.afterTo.all(scanOptions.after ?? '', upper, take);
        } else {
          rows =
            upper === undefined
              ? scans.from.all(prefix, take)
              : scans.fromTo.all(prefix, upper, take);
        }
        const items = rows.slice(0, scanOptions.limit).map(toRow);
        const last = items.at(-1);
        return rows.length > scanOptions.limit && last ? { items, next: last.key } : { items };
      });
    },

    close(): void {
      if (owned && db.isOpen) db.close();
    },
  };
}

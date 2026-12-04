/**
 * `@eachform/server/storage/sqlite`: feature storage in a SQLite file through Node's built-in
 * `node:sqlite` (no dependency).
 *
 * **Single node.** A SQLite file lives on one machine: every process that serves the app must
 * open the same local file, so this adapter suits one-server deployments, development and
 * tests, not replicas on several hosts. Several processes on the same host are fine (WAL and
 * `BEGIN IMMEDIATE` serialize their writes). Network file systems are not: SQLite's locking is
 * unreliable on them.
 *
 * **Never blocks the event loop on a lock (WP-P2R finding 9).** `node:sqlite` is synchronous, so
 * SQLite's own busy timeout would spin inside the call and stall every request of the process
 * while another process holds the write lock (up to the whole timeout, 5 s by default). The
 * adapter gives SQLite only a short busy timeout ({@link LOCK_SPIN_MS}, the most one attempt may
 * block) and waits for the lock between attempts with timers, up to `busyTimeoutMs` in total. A
 * worker thread was not used: `node:sqlite` connections cannot move between threads (the
 * `database` option hands over the caller's connection), and every call would pay a message
 * round trip and a copy of its values.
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
  /**
   * How long a call waits in total for another connection's lock, in ms, without blocking the
   * event loop (attempts {@link LOCK_SPIN_MS} apart at most). Default 5000.
   */
  readonly busyTimeoutMs?: number;
};

/** The SQLite adapter. */
export interface SqliteStore extends StorageAdapter {
  /** Closes the database if the adapter opened it (`path`); a no-op for a passed `database`. */
  close(): void;
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/** The longest one attempt may block the event loop waiting for a lock inside SQLite, in ms. */
export const LOCK_SPIN_MS = 10;

/** `SQLITE_BUSY` or `SQLITE_LOCKED`, including their extended codes. */
function isBusy(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const code = error['errcode'];
  return typeof code === 'number' && ((code & 0xff) === 5 || (code & 0xff) === 6);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
// Stored identity, not a missed rename: existing hosts keep their `adaptive_storage` table.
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
  db.exec(`PRAGMA busy_timeout = ${Math.min(busyTimeout, LOCK_SPIN_MS)}`);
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

  /** Runs `work`, retrying with timers (never a blocking wait) while the database is busy. */
  const retrying = async <T>(work: () => T): Promise<T> => {
    const deadline = Date.now() + busyTimeout;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return work();
      } catch (error) {
        if (!isBusy(error) || Date.now() >= deadline) throw error;
      }
      // oxlint-disable-next-line no-await-in-loop -- waits between attempts on purpose
      await sleep(1 + Math.random() * Math.min(2 ** attempt, 50));
    }
  };

  return {
    get(key: string): Promise<StoredEntry | null> {
      return retrying(() => {
        assertKey(key);
        const row = selectOne.get(key);
        if (row === undefined) return null;
        const { value, version } = toRow(row);
        return { value, version };
      });
    },

    commit(ops: readonly CommitOp[]): Promise<CommitResult> {
      return Promise.resolve().then(async () => {
        assertCommitOps(ops);
        return retrying(() => commitSync(ops));
      });
    },

    scan(prefix: string, scanOptions: ScanOptions): Promise<ScanPage> {
      return retrying((): ScanPage => {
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

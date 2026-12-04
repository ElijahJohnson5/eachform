/**
 * `@eachform/server/storage/postgres`: feature storage in one table of the host's own Postgres,
 * through the host's own `pg` pool (node-postgres, an optional peer dependency; nothing here
 * imports it).
 *
 * ```ts
 * import { Pool } from 'pg';
 * import { postgresTlsConfig } from '@eachform/server/tls';
 * import { postgresStore } from '@eachform/server/storage/postgres';
 *
 * const pool = new Pool({ ...postgresTlsConfig(process.env.EACHFORM_STORAGE_DATABASE_URL!), max: 5 });
 * const storage = postgresStore({ pool, schema: 'adaptive' });
 * await storage.ensureSchema(); // or apply postgresStorageSql({ schema: 'adaptive' }) in a migration
 * ```
 *
 * TLS is the pool's business: build it with `postgresTlsConfig` from `@eachform/server/tls` for
 * TLS 1.3 with ML-KEM key exchange (ADR-0010). All SQL is parameterised; the schema and table
 * names are validated identifiers, quoted.
 */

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

/** The part of a node-postgres `QueryResult` the adapter reads. */
export interface PgQueryResult {
  readonly rows: readonly unknown[];
  readonly rowCount: number | null;
}

/** The part of a node-postgres `PoolClient` the adapter uses. */
export interface PgClientLike {
  query(text: string, values?: unknown[]): Promise<PgQueryResult>;
  release(destroy?: boolean | Error): void;
}

/** The part of a node-postgres `Pool` the adapter uses (a `pg.Pool` fits). */
export interface PgPoolLike {
  query(text: string, values?: unknown[]): Promise<PgQueryResult>;
  connect(): Promise<PgClientLike>;
}

/** Where the table lives. */
export interface PostgresStorageLocation {
  /** Schema (`^[a-z_][a-z0-9_]{0,62}$`). Default `adaptive`. */
  readonly schema?: string;
  /** Table (same pattern). Default `feature_storage`. */
  readonly table?: string;
}

/** Options of {@link postgresStore}. */
export interface PostgresStoreOptions extends PostgresStorageLocation {
  /** The host's pool. The adapter borrows one client per commit and never ends the pool. */
  readonly pool: PgPoolLike;
}

/** The Postgres adapter. */
export interface PostgresStore extends StorageAdapter {
  /** Creates the schema and table if they are missing ({@link postgresStorageSql}). */
  ensureSchema(): Promise<void>;
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

function qualifiedName(location: PostgresStorageLocation): { schema: string; table: string } {
  // Stored identity, not a missed rename: existing hosts keep their `adaptive` storage schema.
  const schema = location.schema ?? 'adaptive';
  const table = location.table ?? 'feature_storage';
  if (!IDENTIFIER.test(schema)) throw new TypeError(`schema must match ${IDENTIFIER.source}`);
  if (!IDENTIFIER.test(table)) throw new TypeError(`table must match ${IDENTIFIER.source}`);
  return { schema, table };
}

/**
 * DDL for the storage table, for a migration or {@link PostgresStore.ensureSchema}: one table,
 * `key text COLLATE "C"` primary key (byte order, so a prefix scan is an index range scan),
 * `value bytea`, `version bigint`. Idempotent.
 */
export function postgresStorageSql(location: PostgresStorageLocation = {}): string {
  const { schema, table } = qualifiedName(location);
  return `CREATE SCHEMA IF NOT EXISTS "${schema}";
CREATE TABLE IF NOT EXISTS "${schema}"."${table}" (
  key text COLLATE "C" NOT NULL PRIMARY KEY CHECK (key <> '' AND octet_length(key) <= 1024),
  value bytea NOT NULL CHECK (octet_length(value) <= 131072),
  version bigint NOT NULL CHECK (version >= 1)
);
`;
}

interface Row {
  key: string;
  value: Uint8Array;
  version: number;
}

function toRow(row: unknown): Row {
  if (!isRecord(row)) throw new TypeError('unexpected row shape in the storage table');
  const { key, value, version } = row;
  const parsed = typeof version === 'string' || typeof version === 'number' ? Number(version) : NaN;
  if (typeof key !== 'string' || !(value instanceof Uint8Array) || !Number.isSafeInteger(parsed)) {
    throw new TypeError('unexpected row shape in the storage table');
  }
  // node-postgres returns a Buffer: hand out a plain Uint8Array like every other adapter.
  return { key, value: new Uint8Array(value), version: parsed };
}

/** Creates the Postgres adapter on the host's pool. Does not touch the database. */
export function postgresStore(options: PostgresStoreOptions): PostgresStore {
  const { schema, table } = qualifiedName(options);
  const pool = options.pool;
  if (typeof pool?.query !== 'function' || typeof pool.connect !== 'function') {
    throw new TypeError('pool must be a node-postgres Pool');
  }
  const name = `"${schema}"."${table}"`;
  const sql = {
    get: `SELECT value, version FROM ${name} WHERE key = $1`,
    exists: `SELECT 1 FROM ${name} WHERE key = $1`,
    insert: `INSERT INTO ${name} (key, value, version) VALUES ($1, $2, 1) ON CONFLICT (key) DO NOTHING`,
    update: `UPDATE ${name} SET value = $2, version = version + 1 WHERE key = $1 AND version = $3 RETURNING version`,
    delete: `DELETE FROM ${name} WHERE key = $1 AND version = $2`,
  };

  /** Applies one op inside the transaction; returns its new version, or null on conflict. */
  const apply = async (client: PgClientLike, op: CommitOp): Promise<number | null> => {
    if (op.value === null) {
      if (op.expectedVersion === null) {
        const found = await client.query(sql.exists, [op.key]);
        return found.rows.length === 0 ? 0 : null;
      }
      const deleted = await client.query(sql.delete, [op.key, op.expectedVersion]);
      return deleted.rowCount === 1 ? 0 : null;
    }
    if (op.expectedVersion === null) {
      const inserted = await client.query(sql.insert, [op.key, op.value]);
      return inserted.rowCount === 1 ? 1 : null;
    }
    const updated = await client.query(sql.update, [op.key, op.value, op.expectedVersion]);
    const row = updated.rows[0];
    return isRecord(row) ? Number(row['version']) : null;
  };

  return {
    async ensureSchema(): Promise<void> {
      await pool.query(postgresStorageSql({ schema, table }));
    },

    async get(key: string): Promise<StoredEntry | null> {
      assertKey(key);
      const result = await pool.query(sql.get, [key]);
      const row = result.rows[0];
      if (!isRecord(row)) return null;
      const { value, version } = toRow({ key, ...row });
      return { value, version };
    },

    async commit(ops: readonly CommitOp[]): Promise<CommitResult> {
      assertCommitOps(ops);
      // Lock rows in one global order (by key) so concurrent batches cannot deadlock.
      const order = ops
        .map((op, index) => ({ op, index }))
        .toSorted((a, b) => compareKeys(a.op.key, b.op.key));
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const versions: number[] = [];
        for (const { op, index } of order) {
          // oxlint-disable-next-line no-await-in-loop -- one connection, one statement at a time
          const version = await apply(client, op);
          if (version === null) {
            // oxlint-disable-next-line no-await-in-loop -- leaves the loop
            await client.query('ROLLBACK');
            return { ok: false, conflictIndex: index };
          }
          versions[index] = version;
        }
        await client.query('COMMIT');
        return { ok: true, versions };
      } catch (error) {
        broken = error instanceof Error ? error : new Error('commit failed');
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        // A client that failed mid-transaction is discarded, not returned to the pool.
        client.release(broken);
      }
    },

    async scan(prefix: string, scanOptions: ScanOptions): Promise<ScanPage> {
      assertScan(prefix, scanOptions);
      const upper = prefixUpperBound(prefix);
      const after =
        scanOptions.after !== undefined && compareKeys(scanOptions.after, prefix) >= 0
          ? scanOptions.after
          : undefined;
      const values: unknown[] = [after ?? prefix];
      let where = after === undefined ? 'key >= $1' : 'key > $1';
      if (upper !== undefined) {
        values.push(upper);
        where += ` AND key < $${values.length}`;
      }
      values.push(scanOptions.limit + 1);
      const result = await pool.query(
        `SELECT key, value, version FROM ${name} WHERE ${where} ORDER BY key LIMIT $${values.length}`,
        values,
      );
      const rows = result.rows.map(toRow);
      const items = rows.slice(0, scanOptions.limit);
      const last = items.at(-1);
      return rows.length > scanOptions.limit && last ? { items, next: last.key } : { items };
    },
  };
}

// The Postgres adapter against the compose Postgres (TLS 1.3 only, ADR-0010). Needs
// `mise run infra:up`; runs in `mise run storage:test` (EACHFORM_STORAGE_TEST=1) and is skipped in
// the plain unit test run. Every test gets its own scratch schema, dropped afterwards.

import { randomBytes } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { postgresTlsConfig } from '../tls.ts';
import { describeStorageAdapter } from './conformance.ts';
import { postgresStorageSql, postgresStore } from './postgres.ts';

const enabled = process.env['EACHFORM_STORAGE_TEST'] === '1';

function databaseUrl(): string {
  const url = process.env['STORAGE_TEST_DATABASE_URL'];
  if (url === undefined || url === '') {
    throw new Error('STORAGE_TEST_DATABASE_URL is not set (mise run storage:test)');
  }
  return url;
}

function newPool(): Pool {
  return new Pool({ ...postgresTlsConfig(databaseUrl()), max: 4 });
}

const scratchSchema = (): string => `p2s_${randomBytes(6).toString('hex')}`;

describe.skipIf(!enabled)('postgres storage adapter', () => {
  describeStorageAdapter(
    'postgres',
    async () => {
      const schema = scratchSchema();
      const pools = [newPool()];
      const adapter = postgresStore({ pool: pools[0] ?? newPool(), schema });
      await adapter.ensureSchema();
      return {
        adapter,
        reopen: () => {
          const pool = newPool();
          pools.push(pool);
          return Promise.resolve(postgresStore({ pool, schema }));
        },
        cleanup: async () => {
          await pools[0]?.query(`DROP SCHEMA "${schema}" CASCADE`);
          await Promise.all(pools.map((pool) => pool.end()));
        },
      };
    },
    { describe, it },
  );

  describe('postgresStore', () => {
    let pool: Pool;
    const schema = scratchSchema();

    beforeAll(async () => {
      pool = newPool();
      await postgresStore({ pool, schema, table: 'data' }).ensureSchema();
    });

    afterAll(async () => {
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await pool.end();
    });

    it('connects over TLS 1.3', async () => {
      const result = await pool.query<{ version: string }>(
        'SELECT version FROM pg_stat_ssl WHERE pid = pg_backend_pid()',
      );
      expect(result.rows[0]?.version).toBe('TLSv1.3');
    });

    it('creates one byte-ordered table and is idempotent', async () => {
      const store = postgresStore({ pool, schema, table: 'data' });
      await store.ensureSchema();
      const columns = await pool.query<{
        column_name: string;
        data_type: string;
        collation_name: string | null;
      }>(
        `SELECT column_name, data_type, collation_name FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'data' ORDER BY ordinal_position`,
        [schema],
      );
      expect(columns.rows).toEqual([
        { column_name: 'key', data_type: 'text', collation_name: 'C' },
        { column_name: 'value', data_type: 'bytea', collation_name: null },
        { column_name: 'version', data_type: 'bigint', collation_name: null },
      ]);
    });

    it('serves prefix scans from the primary key index', async () => {
      const store = postgresStore({ pool, schema, table: 'data' });
      const ops = Array.from({ length: 32 }, (_, index) => ({
        key: `plan/${String(index).padStart(3, '0')}`,
        value: new Uint8Array([index]),
        expectedVersion: null,
      }));
      await store.commit(ops);
      await pool.query(`ANALYZE "${schema}"."data"`);
      const client = await pool.connect();
      try {
        await client.query('SET enable_seqscan = off');
        const plan = await client.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN SELECT key, value, version FROM "${schema}"."data" WHERE key >= $1 AND key < $2 ORDER BY key LIMIT 51`,
          ['plan/', 'plan0'],
        );
        expect(plan.rows.map((row) => row['QUERY PLAN']).join('\n')).toMatch(
          /Index Scan using data_pkey/,
        );
      } finally {
        client.release();
      }
    });

    it('validates identifiers and never interpolates anything else', () => {
      expect(() => postgresStorageSql({ schema: 'x"; DROP SCHEMA public; --' })).toThrow(TypeError);
      expect(() => postgresStore({ pool, table: 'Data' })).toThrow(TypeError);
      expect(postgresStorageSql({ schema: 'adaptive' })).toContain('"adaptive"."feature_storage"');
    });

    it('returns a failed connection to the pool as broken, and keeps working', async () => {
      const store = postgresStore({ pool, schema, table: 'data' });
      const broken = postgresStore({ pool, schema: 'p2s_missing_schema', table: 'data' });
      await expect(
        broken.commit([{ key: 'x', value: new Uint8Array([1]), expectedVersion: null }]),
      ).rejects.toThrow(/does not exist/);
      expect(
        await store.commit([
          { key: 'after-error', value: new Uint8Array([1]), expectedVersion: null },
        ]),
      ).toEqual({ ok: true, versions: [1] });
    });
  });
});

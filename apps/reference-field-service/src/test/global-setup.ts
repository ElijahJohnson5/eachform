import { postgresTlsConfig } from '@adaptive/server/tls';
import { Pool } from 'pg';

import { migrate } from '../server/db/migrate.ts';

/**
 * Recreates the test database schema and applies the migrations once per run. Refuses to run
 * against a database whose name doesn't end in `_test`, since it drops everything.
 */
export async function setup(): Promise<void> {
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') {
    throw new Error('DATABASE_URL is not set; run the database tests with `mise run refapp:test`');
  }
  const database = new URL(url).pathname.slice(1);
  if (!database.endsWith('_test')) {
    throw new Error(`refusing to reset database "${database}": its name must end in _test`);
  }
  const pool = new Pool({ ...postgresTlsConfig(url), max: 1 });
  try {
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('DROP SCHEMA IF EXISTS adaptive CASCADE');
    await pool.query('CREATE SCHEMA public');
    await migrate(pool);
  } finally {
    await pool.end();
  }
}

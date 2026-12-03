import 'server-only';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

import * as schema from './schema.ts';

export type Database = NodePgDatabase<typeof schema>;
/** A transaction handle, usable wherever a `Database` is accepted for queries. */
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

interface DbState {
  readonly pool: Pool;
  readonly db: Database;
}

// Cached on globalThis so `next dev` hot reloads reuse one pool.
const globalForDb = globalThis as typeof globalThis & { fieldServiceDb?: DbState | undefined };

function databaseUrl(): string {
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') {
    throw new Error('DATABASE_URL is not set (see apps/reference-field-service/README.md)');
  }
  return url;
}

function state(): DbState {
  if (globalForDb.fieldServiceDb === undefined) {
    const pool = new Pool({ connectionString: databaseUrl(), max: 10 });
    globalForDb.fieldServiceDb = { pool, db: drizzle(pool, { schema }) };
  }
  return globalForDb.fieldServiceDb;
}

/** The shared database handle (connection pool created on first use). */
export function getDb(): Database {
  return state().db;
}

export function getPool(): Pool {
  return state().pool;
}

/** Closes the pool (scripts and tests). */
export async function closeDb(): Promise<void> {
  const current = globalForDb.fieldServiceDb;
  globalForDb.fieldServiceDb = undefined;
  await current?.pool.end();
}

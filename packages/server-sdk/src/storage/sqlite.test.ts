import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { wallBound } from '../test-clock.ts';
import { describeStorageAdapter } from './conformance.ts';
import { sqliteStorageSql, sqliteStore } from './sqlite.ts';
import type { SqliteStore } from './sqlite.ts';

describeStorageAdapter(
  'sqlite',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'p2s-sqlite-'));
    const path = join(dir, 'storage.db');
    const opened: SqliteStore[] = [sqliteStore({ path })];
    return {
      adapter: opened[0] ?? sqliteStore({ path }),
      reopen: () => {
        const store = sqliteStore({ path });
        opened.push(store);
        return Promise.resolve(store);
      },
      cleanup: async () => {
        for (const store of opened) store.close();
        await rm(dir, { recursive: true, force: true });
      },
    };
  },
  { describe, it },
);

/** Runs a Node script in a child process and resolves with its exit code or signal. */
function runChild(script: string, args: string[]): Promise<number | string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code !== null && code !== 0 && code !== 7) reject(new Error(stderr));
      else resolve(signal ?? code ?? -1);
    });
  });
}

// The child-process tests start several Node processes; they load the machine enough to upset
// the Phase 1 latency-budget tests running beside them, so they run in `mise run storage:test`.
const multiProcess = process.env['EACHFORM_STORAGE_TEST'] === '1';

describe('sqliteStore', () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'p2s-sqlite-'));
    path = join(dir, 'storage.db');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('runs in WAL mode with full sync on a STRICT table', () => {
    const store = sqliteStore({ path });
    const db = new DatabaseSync(path);
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(
      String(
        db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'eachform_storage'").get()?.['sql'],
      ),
    ).toContain('STRICT');
    db.close();
    store.close();
  });

  it('adopts a caller-owned database and leaves it open', async () => {
    const db = new DatabaseSync(path);
    const store = sqliteStore({ database: db, table: 'feature_data' });
    await store.commit([{ key: 'k', value: new Uint8Array([1]), expectedVersion: null }]);
    store.close();
    expect(db.isOpen).toBe(true);
    expect(db.prepare('SELECT count(*) AS n FROM feature_data').get()).toEqual({ n: 1 });
    db.close();
  });

  // WP-P2R finding 9: SQLite's own busy timeout spins inside the synchronous call.
  it('waits for another connection’s write lock without blocking the event loop', async () => {
    const store = sqliteStore({ path });
    await store.commit([{ key: 'k', value: new Uint8Array([1]), expectedVersion: null }]);
    const other = new DatabaseSync(path);
    other.exec('BEGIN IMMEDIATE'); // holds the write lock
    // Released by a timer of this very process: a blocking wait could never see it.
    setTimeout(() => other.exec('COMMIT'), 400);
    let maxLag = 0;
    let last = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      maxLag = Math.max(maxLag, now - last);
      last = now;
    }, 5);
    const started = performance.now();
    const result = await store.commit([
      { key: 'k', value: new Uint8Array([2]), expectedVersion: 1 },
    ]);
    clearInterval(ticker);
    // Succeeding at all proves the event loop ran while waiting: only this process's timer
    // releases the lock, and a wait that blocked for the whole busy timeout fails instead.
    expect(result).toEqual({ ok: true, versions: [2] });
    expect(performance.now() - started).toBeGreaterThanOrEqual(350);
    // Each attempt blocks at most LOCK_SPIN_MS (10 ms). Event-loop lag also counts the time the
    // machine did not run this process, so the 200 ms bound applies in the strict suite only.
    expect(maxLag).toBeLessThan(wallBound(200));
    other.close();
    store.close();
  });

  it('gives up after busyTimeoutMs with the busy error', async () => {
    const store = sqliteStore({ path, busyTimeoutMs: 50 });
    const other = new DatabaseSync(path);
    other.exec('BEGIN IMMEDIATE');
    await expect(
      store.commit([{ key: 'k', value: new Uint8Array([1]), expectedVersion: null }]),
    ).rejects.toThrow(/locked|busy/i);
    other.exec('ROLLBACK');
    other.close();
    store.close();
  });

  it('validates the table name', () => {
    expect(() => sqliteStorageSql('x"; DROP TABLE y; --')).toThrow(TypeError);
    expect(() => sqliteStore({ path, table: 'Bad' })).toThrow(TypeError);
  });

  it.skipIf(!multiProcess)(
    'keeps nothing from a process that dies inside a transaction',
    async () => {
      const store = sqliteStore({ path });
      await store.commit([{ key: 'kept', value: new Uint8Array([1]), expectedVersion: null }]);
      // A writer that crashes (exit without COMMIT or ROLLBACK) halfway through a batch.
      const script = `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('BEGIN IMMEDIATE');
      db.prepare('INSERT INTO eachform_storage (key, value, version) VALUES (?, ?, 1)').run('half', new Uint8Array([2]));
      db.prepare('UPDATE eachform_storage SET value = ?, version = 2 WHERE key = ?').run(new Uint8Array([9]), 'kept');
      process.exit(7);
    `;
      expect(await runChild(script, [path])).toBe(7);
      expect(await store.get('half')).toBeNull();
      expect(await store.get('kept')).toEqual({ value: new Uint8Array([1]), version: 1 });
      // The lock is gone: writes go on.
      expect(
        await store.commit([{ key: 'kept', value: new Uint8Array([3]), expectedVersion: 1 }]),
      ).toEqual({
        ok: true,
        versions: [2],
      });
      store.close();
    },
  );

  it.skipIf(!multiProcess)('keeps every batch a killed process committed', async () => {
    const adapterUrl = new URL('./sqlite.ts', import.meta.url).href;
    // The child commits through the adapter, then is killed with SIGKILL (no clean shutdown).
    const script = `
      const { sqliteStore } = await import(${JSON.stringify(adapterUrl)});
      const store = sqliteStore({ path: process.argv[1] });
      for (let i = 0; i < 20; i += 1) {
        await store.commit([{ key: 'k' + String(i).padStart(2, '0'), value: new Uint8Array([i]), expectedVersion: null }]);
      }
      process.kill(process.pid, 'SIGKILL');
    `;
    expect(await runChild(script, [path])).toBe('SIGKILL');
    const store = sqliteStore({ path });
    const page = await store.scan('k', { limit: 100 });
    expect(page.items.map((item) => item.key)).toEqual(
      Array.from({ length: 20 }, (_, index) => `k${String(index).padStart(2, '0')}`),
    );
    store.close();
  });

  it.skipIf(!multiProcess)('serializes writers in separate processes on one file', async () => {
    const adapterUrl = new URL('./sqlite.ts', import.meta.url).href;
    const store = sqliteStore({ path });
    await store.commit([
      { key: 'counter', value: new TextEncoder().encode('0'), expectedVersion: null },
    ]);
    const script = `
      const { sqliteStore } = await import(${JSON.stringify(adapterUrl)});
      const store = sqliteStore({ path: process.argv[1] });
      for (let done = 0; done < 25; ) {
        const entry = await store.get('counter');
        const next = new TextEncoder().encode(String(Number(new TextDecoder().decode(entry.value)) + 1));
        if ((await store.commit([{ key: 'counter', value: next, expectedVersion: entry.version }])).ok) done += 1;
      }
      store.close();
    `;
    await Promise.all([
      runChild(script, [path]),
      runChild(script, [path]),
      runChild(script, [path]),
    ]);
    const entry = await store.get('counter');
    expect(new TextDecoder().decode(entry?.value)).toBe('75');
    store.close();
  });
});

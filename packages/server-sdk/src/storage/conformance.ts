/**
 * The storage adapter conformance suite, exported as `describeStorageAdapter` from
 * `@eachform/server/testing`. Every built-in adapter runs it, and so must a custom one: it checks
 * the contract in `adapter.ts` (compare-and-set, atomic batches, ordered paged prefix scans,
 * concurrent writers, value and key limits, Unicode, durability across a reopen), then runs the
 * feature store on top of the adapter and checks tenant isolation through it.
 *
 * Test-runner neutral: pass your runner's `describe` and `it` (vitest, jest, `node:test` all
 * fit). Assertions use `node:assert/strict`.
 *
 * ```ts
 * import { describe, it } from 'vitest';
 * import { describeStorageAdapter } from '@eachform/server/testing';
 *
 * describeStorageAdapter('my adapter', async () => {
 *   const backend = await createIsolatedBackend();
 *   return { adapter: myAdapter(backend), reopen: async () => myAdapter(await backend.connectAgain()), cleanup: () => backend.drop() };
 * }, { describe, it });
 * ```
 */

/* oxlint-disable no-await-in-loop -- storage tests build state step by step; the order of
   writes is what they check. */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import type { FeatureStorage } from '@eachform/protocol';

import type { TrustedContext } from '../context.ts';
import { safeLogger } from '../logger.ts';
import {
  MAX_COMMIT_OPS,
  MAX_KEY_BYTES,
  MAX_SCAN_LIMIT,
  MAX_VALUE_BYTES,
  compareKeys,
} from './adapter.ts';
import type { CommitOp, StorageAdapter } from './adapter.ts';
import { StorageConflictError, StorageError } from './errors.ts';
import { StorageService } from './feature-store.ts';
import type { FeatureStorageTarget } from './feature-store.ts';

/** What the factory returns for each test: a fresh, isolated backend. */
export interface StorageAdapterHarness {
  readonly adapter: StorageAdapter;
  /**
   * A second adapter on the same backing store over a new connection (a new pool, client or
   * database handle). Used for cross-connection concurrency and for "committed data survives a
   * reopen". Omit for a backend without one (the in-memory adapter).
   */
  readonly reopen?: () => Promise<StorageAdapter>;
  /** Releases everything the factory and `reopen` opened. */
  readonly cleanup?: () => Promise<void>;
}

/** The test-runner functions the suite needs. */
export interface ConformanceTestApi {
  describe(name: string, body: () => void): void;
  it(name: string, body: () => Promise<void>): void;
}

const encoder = new TextEncoder();
/** U+FFFD and U+E000 (private use): BMP code points above the surrogates, spelled out because
 * the formatter would print them raw. Astral code points must sort after them. */
const REPLACEMENT = String.fromCodePoint(0xfffd);
const PRIVATE_USE = String.fromCodePoint(0xe000);

/**
 * Lets timers run between retries: an in-process adapter resolves on microtasks only, so a
 * retry loop against a broken one would otherwise starve the test runner's timeout.
 */
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const bytes = (text: string): Uint8Array => encoder.encode(text);
const text = (value: Uint8Array): string => new TextDecoder().decode(value);

async function put(adapter: StorageAdapter, key: string, value: string): Promise<number> {
  const current = await adapter.get(key);
  const result = await adapter.commit([
    { key, value: bytes(value), expectedVersion: current?.version ?? null },
  ]);
  assert.ok(result.ok, `put ${key}`);
  return result.versions[0] ?? 0;
}

async function scanAll(
  adapter: StorageAdapter,
  prefix: string,
  limit: number,
): Promise<string[][]> {
  const pages: string[][] = [];
  let after: string | undefined;
  for (let guard = 0; guard < 1000; guard += 1) {
    const page = await adapter.scan(prefix, { limit, after });
    assert.ok(page.items.length <= limit, 'page larger than limit');
    pages.push(page.items.map((item) => item.key));
    if (page.next === undefined) return pages;
    assert.equal(page.next, page.items.at(-1)?.key, 'next is the last key of the page');
    after = page.next;
  }
  throw new Error('scan did not terminate');
}

/**
 * Registers the conformance suite for one adapter. `factory` runs once per test and must return
 * an empty, isolated backend (a fresh schema, key prefix or file).
 */
export function describeStorageAdapter(
  name: string,
  factory: () => Promise<StorageAdapterHarness>,
  api: ConformanceTestApi,
): void {
  const { describe, it } = { describe: api.describe.bind(api), it: api.it.bind(api) };
  /** Runs `body` with a fresh harness and always cleans up. */
  const test = (
    title: string,
    body: (harness: StorageAdapterHarness, p: string) => Promise<void>,
  ) =>
    it(title, async () => {
      const harness = await factory();
      // Keys of each test live under their own random prefix, even on a shared backend.
      const p = `conformance/${randomBytes(6).toString('hex')}/`;
      try {
        await body(harness, p);
      } finally {
        await harness.cleanup?.();
      }
    });

  describe(`storage adapter conformance: ${name}`, () => {
    describe('get and compare-and-set', () => {
      test('returns null for a missing key', async ({ adapter }, p) => {
        assert.equal(await adapter.get(`${p}missing`), null);
      });

      test('creates at version 1 and returns copies of the value', async ({ adapter }, p) => {
        const result = await adapter.commit([
          { key: `${p}a`, value: bytes('one'), expectedVersion: null },
        ]);
        assert.deepEqual(result, { ok: true, versions: [1] });
        const entry = await adapter.get(`${p}a`);
        assert.ok(entry);
        assert.equal(entry.version, 1);
        assert.equal(text(entry.value), 'one');
        entry.value.fill(0);
        assert.equal(text((await adapter.get(`${p}a`))?.value ?? bytes('')), 'one');
      });

      test('updates against the current version only', async ({ adapter }, p) => {
        const key = `${p}a`;
        await adapter.commit([{ key, value: bytes('v1'), expectedVersion: null }]);
        assert.deepEqual(await adapter.commit([{ key, value: bytes('v2'), expectedVersion: 1 }]), {
          ok: true,
          versions: [2],
        });
        assert.deepEqual(
          await adapter.commit([{ key, value: bytes('stale'), expectedVersion: 1 }]),
          { ok: false, conflictIndex: 0 },
        );
        assert.deepEqual(
          await adapter.commit([{ key, value: bytes('exists'), expectedVersion: null }]),
          { ok: false, conflictIndex: 0 },
        );
        assert.deepEqual(
          await adapter.commit([{ key: `${p}missing`, value: bytes('x'), expectedVersion: 1 }]),
          { ok: false, conflictIndex: 0 },
        );
        const entry = await adapter.get(key);
        assert.equal(entry?.version, 2);
        assert.equal(text(entry?.value ?? bytes('')), 'v2');
      });

      test('versions grow by one on every update', async ({ adapter }, p) => {
        const key = `${p}counter`;
        for (let expected = 1; expected <= 30; expected += 1) {
          const result = await adapter.commit([
            {
              key,
              value: bytes(String(expected)),
              expectedVersion: expected === 1 ? null : expected - 1,
            },
          ]);
          assert.deepEqual(result, { ok: true, versions: [expected] });
        }
      });

      test('deletes against the current version; a later create starts at 1', async ({
        adapter,
      }, p) => {
        const key = `${p}a`;
        await adapter.commit([{ key, value: bytes('v1'), expectedVersion: null }]);
        await adapter.commit([{ key, value: bytes('v2'), expectedVersion: 1 }]);
        assert.deepEqual(await adapter.commit([{ key, value: null, expectedVersion: 1 }]), {
          ok: false,
          conflictIndex: 0,
        });
        assert.deepEqual(await adapter.commit([{ key, value: null, expectedVersion: 2 }]), {
          ok: true,
          versions: [0],
        });
        assert.equal(await adapter.get(key), null);
        assert.deepEqual((await adapter.scan(p, { limit: 10 })).items, []);
        assert.deepEqual(
          await adapter.commit([{ key, value: bytes('again'), expectedVersion: null }]),
          { ok: true, versions: [1] },
        );
      });

      test('a delete with expectedVersion null asserts absence', async ({ adapter }, p) => {
        assert.deepEqual(
          await adapter.commit([{ key: `${p}a`, value: null, expectedVersion: null }]),
          {
            ok: true,
            versions: [0],
          },
        );
        await adapter.commit([{ key: `${p}a`, value: bytes('x'), expectedVersion: null }]);
        assert.deepEqual(
          await adapter.commit([{ key: `${p}a`, value: null, expectedVersion: null }]),
          {
            ok: false,
            conflictIndex: 0,
          },
        );
      });
    });

    describe('atomic batches', () => {
      test('applies every op of a batch', async ({ adapter }, p) => {
        await adapter.commit([{ key: `${p}b`, value: bytes('b1'), expectedVersion: null }]);
        await adapter.commit([{ key: `${p}c`, value: bytes('c1'), expectedVersion: null }]);
        const result = await adapter.commit([
          { key: `${p}a`, value: bytes('a1'), expectedVersion: null },
          { key: `${p}b`, value: bytes('b2'), expectedVersion: 1 },
          { key: `${p}c`, value: null, expectedVersion: 1 },
        ]);
        assert.deepEqual(result, { ok: true, versions: [1, 2, 0] });
        assert.equal(text((await adapter.get(`${p}a`))?.value ?? bytes('')), 'a1');
        assert.equal(text((await adapter.get(`${p}b`))?.value ?? bytes('')), 'b2');
        assert.equal(await adapter.get(`${p}c`), null);
      });

      for (const failing of [0, 1, 2, 3]) {
        test(`writes nothing when op ${failing} of 4 fails, and names it`, async ({
          adapter,
        }, p) => {
          for (const key of ['k0', 'k1', 'k2', 'k3']) {
            await adapter.commit([
              { key: `${p}${key}`, value: bytes(`${key}v1`), expectedVersion: null },
            ]);
          }
          // Mixed puts, a delete and a create; only `failing` has a wrong precondition.
          const ops: CommitOp[] = [
            { key: `${p}k0`, value: bytes('k0v2'), expectedVersion: failing === 0 ? 7 : 1 },
            { key: `${p}k1`, value: null, expectedVersion: failing === 1 ? 7 : 1 },
            { key: `${p}new`, value: bytes('new'), expectedVersion: null },
            { key: `${p}k3`, value: bytes('k3v2'), expectedVersion: failing === 3 ? null : 1 },
          ];
          if (failing === 2) {
            await adapter.commit([
              { key: `${p}new`, value: bytes('existing'), expectedVersion: null },
            ]);
          }
          assert.deepEqual(await adapter.commit(ops), { ok: false, conflictIndex: failing });
          for (const key of ['k0', 'k1', 'k2', 'k3']) {
            const entry = await adapter.get(`${p}${key}`);
            assert.equal(entry?.version, 1, `${key} unchanged`);
            assert.equal(text(entry?.value ?? bytes('')), `${key}v1`);
          }
          const created = await adapter.get(`${p}new`);
          if (failing === 2) assert.equal(text(created?.value ?? bytes('')), 'existing');
          else assert.equal(created, null);
        });
      }

      test(`accepts ${MAX_COMMIT_OPS} ops and rejects more`, async ({ adapter }, p) => {
        const ops = Array.from({ length: MAX_COMMIT_OPS }, (_, index) => ({
          key: `${p}${String(index).padStart(3, '0')}`,
          value: bytes(String(index)),
          expectedVersion: null,
        }));
        const result = await adapter.commit(ops);
        assert.ok(result.ok);
        assert.equal(result.versions.length, MAX_COMMIT_OPS);
        assert.equal((await adapter.scan(p, { limit: 100 })).items.length, MAX_COMMIT_OPS);
        await assert.rejects(async () =>
          adapter.commit([...ops, { key: `${p}extra`, value: bytes('x'), expectedVersion: null }]),
        );
      });

      test('rejects invalid batches without writing', async ({ adapter }, p) => {
        const op = { key: `${p}a`, value: bytes('x'), expectedVersion: null };
        await assert.rejects(async () => adapter.commit([]));
        await assert.rejects(async () => adapter.commit([op, op]));
        await assert.rejects(async () => adapter.commit([{ ...op, key: '' }]));
        await assert.rejects(async () => adapter.commit([{ ...op, key: `${p}nul\u0000` }]));
        await assert.rejects(async () => adapter.commit([{ ...op, expectedVersion: 0 }]));
        await assert.rejects(async () => adapter.commit([{ ...op, expectedVersion: 1.5 }]));
        assert.equal(await adapter.get(`${p}a`), null);
      });
    });

    describe('scans', () => {
      test('returns keys in order, paged, with next only when more follow', async ({
        adapter,
      }, p) => {
        const keys = Array.from(
          { length: 25 },
          (_, index) => `${p}item/${String(index).padStart(2, '0')}`,
        );
        // Insert in a scrambled order (7 is coprime with 25: a permutation).
        for (let index = 0; index < keys.length; index += 1) {
          const key = keys[(index * 7) % keys.length] ?? '';
          await put(adapter, key, key);
        }
        const pages = await scanAll(adapter, `${p}item/`, 10);
        assert.deepEqual(
          pages.map((page) => page.length),
          [10, 10, 5],
        );
        assert.deepEqual(pages.flat(), keys);
        const exact = await scanAll(adapter, `${p}item/`, 25);
        assert.deepEqual(
          exact.map((page) => page.length),
          [25],
        );
        const twenty = await adapter.scan(`${p}item/`, { limit: 20, after: keys[4] });
        assert.equal(twenty.items.length, 20);
        assert.equal(twenty.next, undefined, 'no next when the page ends exactly at the last key');
        const page = await adapter.scan(`${p}item/`, { limit: 3 });
        assert.deepEqual(
          page.items.map((item) => [item.key, text(item.value), item.version]),
          keys.slice(0, 3).map((key) => [key, key, 1]),
        );
      });

      test('stays inside the prefix', async ({ adapter }, p) => {
        for (const key of [
          'a/b',
          'a/b/',
          'a/b/1',
          'a/b/2',
          'a/bc',
          'a/bc/1',
          'a/b0',
          'a/a/9',
          'a/c',
        ]) {
          await put(adapter, `${p}${key}`, key);
        }
        const inside = (await adapter.scan(`${p}a/b/`, { limit: 100 })).items.map(
          (item) => item.key,
        );
        assert.deepEqual(inside, [`${p}a/b/`, `${p}a/b/1`, `${p}a/b/2`]);
        // `after` outside the prefix: before it starts at the prefix, after it is empty.
        const before = await adapter.scan(`${p}a/b/`, { limit: 100, after: `${p}a/a/9` });
        assert.deepEqual(
          before.items.map((item) => item.key),
          inside,
        );
        const beyond = await adapter.scan(`${p}a/b/`, { limit: 100, after: `${p}a/bc` });
        assert.deepEqual(beyond.items, []);
        const all = (await adapter.scan(p, { limit: 100 })).items.map((item) => item.key);
        assert.equal(all.length, 9);
      });

      test('rejects invalid scan arguments', async ({ adapter }, p) => {
        await assert.rejects(async () => adapter.scan(p, { limit: 0 }));
        await assert.rejects(async () => adapter.scan(p, { limit: MAX_SCAN_LIMIT + 1 }));
        await assert.rejects(async () => adapter.scan(p, { limit: 1.5 }));
        assert.deepEqual((await adapter.scan(p, { limit: MAX_SCAN_LIMIT })).items, []);
      });
    });

    describe('values and keys', () => {
      test('stores values up to the limit byte for byte', async ({ adapter }, p) => {
        const large = new Uint8Array(MAX_VALUE_BYTES);
        for (let index = 0; index < large.length; index += 1) large[index] = (index * 31 + 7) % 256;
        assert.ok(
          (await adapter.commit([{ key: `${p}large`, value: large, expectedVersion: null }])).ok,
        );
        assert.deepEqual((await adapter.get(`${p}large`))?.value, large);
        assert.deepEqual((await adapter.scan(p, { limit: 1 })).items[0]?.value, large);
        await assert.rejects(async () =>
          adapter.commit([
            { key: `${p}huge`, value: new Uint8Array(MAX_VALUE_BYTES + 1), expectedVersion: null },
          ]),
        );
        assert.equal(await adapter.get(`${p}huge`), null);
      });

      test('stores empty values and every byte value', async ({ adapter }, p) => {
        const all = Uint8Array.from({ length: 256 }, (_, index) => index);
        await adapter.commit([
          { key: `${p}empty`, value: new Uint8Array(0), expectedVersion: null },
          { key: `${p}bytes`, value: all, expectedVersion: null },
        ]);
        assert.deepEqual((await adapter.get(`${p}empty`))?.value, new Uint8Array(0));
        assert.deepEqual((await adapter.get(`${p}bytes`))?.value, all);
      });

      test('accepts keys up to the limit', async ({ adapter }, p) => {
        const key = p + 'k'.repeat(MAX_KEY_BYTES - p.length);
        assert.ok((await adapter.commit([{ key, value: bytes('x'), expectedVersion: null }])).ok);
        assert.equal((await adapter.get(key))?.version, 1);
        await assert.rejects(async () =>
          adapter.commit([{ key: `${key}k`, value: bytes('x'), expectedVersion: null }]),
        );
      });

      test('handles Unicode keys and values, ordered by code point', async ({ adapter }, p) => {
        const names = [
          'z',
          'é',
          'Ω',
          '日本',
          REPLACEMENT,
          PRIVATE_USE,
          '😀',
          '𝄞',
          'a😀b',
          'ä',
          'A',
        ];
        for (const label of names) await put(adapter, `${p}${label}`, `value ${label} ✓ 🚀`);
        const scanned = (await scanAll(adapter, p, 4)).flat();
        const expected = names.map((label) => `${p}${label}`).toSorted(compareKeys);
        assert.deepEqual(scanned, expected);
        for (const label of names) {
          assert.equal(
            text((await adapter.get(`${p}${label}`))?.value ?? bytes('')),
            `value ${label} ✓ 🚀`,
          );
        }
        // A prefix ending in an astral code point.
        await put(adapter, `${p}😀/1`, 'one');
        await put(adapter, `${p}😁`, 'next');
        assert.deepEqual(
          (await adapter.scan(`${p}😀`, { limit: 10 })).items.map((item) => item.key),
          [`${p}😀`, `${p}😀/1`],
        );
      });
    });

    describe('concurrency', () => {
      test('concurrent read-modify-write loops lose no update', async (harness, p) => {
        const second = harness.reopen ? await harness.reopen() : harness.adapter;
        const adapters = [harness.adapter, second];
        const key = `${p}counter`;
        await harness.adapter.commit([{ key, value: bytes('0'), expectedVersion: null }]);
        const increment = async (adapter: StorageAdapter): Promise<number> => {
          for (let attempt = 0; ; attempt += 1) {
            assert.ok(attempt < 500, 'too many conflicts');
            await yieldToEventLoop();
            const entry = await adapter.get(key);
            assert.ok(entry);
            const next = String(Number(text(entry.value)) + 1);
            const result = await adapter.commit([
              { key, value: bytes(next), expectedVersion: entry.version },
            ]);
            if (result.ok) return attempt;
          }
        };
        const writers = 8;
        const each = 10;
        await Promise.all(
          Array.from({ length: writers }, async (_, writer) => {
            for (let n = 0; n < each; n += 1)
              await increment(adapters[writer % 2] ?? harness.adapter);
          }),
        );
        const final = await harness.adapter.get(key);
        assert.equal(text(final?.value ?? bytes('')), String(writers * each));
        assert.equal(final?.version, writers * each + 1);
      });

      test('exactly one of many concurrent creates wins', async (harness, p) => {
        const second = harness.reopen ? await harness.reopen() : harness.adapter;
        const results = await Promise.all(
          Array.from({ length: 12 }, (_, index) =>
            (index % 2 === 0 ? harness.adapter : second).commit([
              { key: `${p}once`, value: bytes(String(index)), expectedVersion: null },
              { key: `${p}side/${index}`, value: bytes('side'), expectedVersion: null },
            ]),
          ),
        );
        assert.equal(results.filter((result) => result.ok).length, 1);
        // The losers wrote nothing, not even their side key.
        assert.equal((await harness.adapter.scan(`${p}side/`, { limit: 100 })).items.length, 1);
      });

      test('overlapping batches in opposite key order all settle', async (harness, p) => {
        const second = harness.reopen ? await harness.reopen() : harness.adapter;
        await harness.adapter.commit([
          { key: `${p}x`, value: bytes('0'), expectedVersion: null },
          { key: `${p}y`, value: bytes('0'), expectedVersion: null },
        ]);
        const swap = async (adapter: StorageAdapter, reverse: boolean): Promise<void> => {
          for (let done = 0, attempt = 0; done < 5; attempt += 1) {
            assert.ok(attempt < 500, 'too many conflicts');
            await yieldToEventLoop();
            const x = await adapter.get(`${p}x`);
            const y = await adapter.get(`${p}y`);
            assert.ok(x && y);
            const ops: CommitOp[] = [
              {
                key: `${p}x`,
                value: bytes(String(Number(text(x.value)) + 1)),
                expectedVersion: x.version,
              },
              {
                key: `${p}y`,
                value: bytes(String(Number(text(y.value)) + 1)),
                expectedVersion: y.version,
              },
            ];
            if ((await adapter.commit(reverse ? ops.toReversed() : ops)).ok) done += 1;
          }
        };
        await Promise.all([
          swap(harness.adapter, false),
          swap(second, true),
          swap(harness.adapter, true),
          swap(second, false),
        ]);
        assert.equal(text((await harness.adapter.get(`${p}x`))?.value ?? bytes('')), '20');
        assert.equal(text((await harness.adapter.get(`${p}y`))?.value ?? bytes('')), '20');
      });
    });

    describe('durability', () => {
      test('committed data is visible through a new connection; failed batches are not', async (harness, p) => {
        await harness.adapter.commit([
          { key: `${p}kept`, value: bytes('kept'), expectedVersion: null },
        ]);
        await harness.adapter.commit([
          { key: `${p}never`, value: bytes('never'), expectedVersion: null },
          { key: `${p}kept`, value: bytes('overwritten'), expectedVersion: 9 },
        ]);
        const reopened = harness.reopen ? await harness.reopen() : harness.adapter;
        assert.equal(text((await reopened.get(`${p}kept`))?.value ?? bytes('')), 'kept');
        assert.equal(await reopened.get(`${p}never`), null);
      });
    });

    describeFeatureStoreIsolation(test, describe);
  });
}

const DECLARATION: FeatureStorage = {
  protocol: 1,
  collections: {
    inspections: {
      version: 1,
      record: {
        type: 'object',
        additionalProperties: false,
        required: ['jobId'],
        properties: {
          jobId: { type: 'string', maxLength: 200 },
          complete: { type: 'boolean' },
          note: { type: 'string', maxLength: 500 },
        },
      },
      indexes: ['jobId', 'complete'],
      maxRecordBytes: 8192,
      maxRecordsPerTenant: 5,
    },
  },
};

function context(tenantId: string, actorId = 'user-1'): TrustedContext {
  return { tenantId, actor: { id: actorId, roles: [] } };
}

const silent = safeLogger({ warn: () => undefined, error: () => undefined });

/** Tenant isolation of the feature store on top of the adapter under test. */
function describeFeatureStoreIsolation(
  test: (title: string, body: (harness: StorageAdapterHarness, p: string) => Promise<void>) => void,
  describe: ConformanceTestApi['describe'],
): void {
  const feature: FeatureStorageTarget = { id: 'installation-compliance', storage: DECLARATION };
  const stores = (adapter: StorageAdapter, p: string) => {
    // A distinct app id per test keeps tests apart on a shared backend.
    const service = new StorageService({
      adapter,
      scope: { appId: `app-${p.split('/')[1] ?? 'x'}`, environment: 'test' },
      logger: silent,
    });
    return {
      a: service.featureStore(context('tenant-a'), feature).collection('inspections'),
      b: service.featureStore(context('tenant-b'), feature).collection('inspections'),
      // Tenant ids that try to look like a path into tenant A.
      crafted: [
        'tenant-a/installation-compliance',
        'tenant-a/',
        'tenant-a/../tenant-a',
        'tenant-a.',
        'tenant-a=',
      ].map((tenantId) =>
        service.featureStore(context(tenantId), feature).collection('inspections'),
      ),
    };
  };

  describe('feature store tenant isolation over this adapter', () => {
    test('tenant B cannot read, list, find or overwrite tenant A records', async ({
      adapter,
    }, p) => {
      const { a, b, crafted } = stores(adapter, p);
      await a.create('job_1', { jobId: 'job_1', complete: true, note: 'secret of A' });
      await a.create('job_2', { jobId: 'job_2', complete: false });
      for (const other of [b, ...crafted]) {
        assert.equal(await other.get('job_1'), null);
        assert.deepEqual((await other.list({ limit: 50 })).records, []);
        assert.deepEqual((await other.findBy('jobId', 'job_1')).records, []);
        assert.deepEqual((await other.findBy('complete', true)).records, []);
        // Updating A's record by id from B: B has no such record.
        await assert.rejects(
          other.update('job_1', { jobId: 'job_1', note: 'from B' }, { expectedVersion: 1 }),
          StorageConflictError,
        );
      }
      // B creating the same id makes B's own record; A's is untouched.
      await b.create('job_1', { jobId: 'job_1', note: 'B' });
      assert.equal((await a.get('job_1'))?.body['note'], 'secret of A');
      assert.equal((await b.get('job_1'))?.body['note'], 'B');
      assert.equal((await a.list()).records.length, 2);
      assert.equal((await b.list()).records.length, 1);
    });

    test('crafted record ids, index values and cursors stay inside the tenant', async ({
      adapter,
    }, p) => {
      const { a, b } = stores(adapter, p);
      await a.create('job_1', { jobId: 'job_1' });
      for (const id of [
        '../tenant-a/installation-compliance/inspections/r/job_1',
        'job_1/',
        '%2E%2E',
        'job 1',
        '',
      ]) {
        await assert.rejects(b.get(id), StorageError);
        await assert.rejects(b.create(id, { jobId: 'x' }), StorageError);
      }
      // Index values that contain the key layout are just values.
      for (const value of ['job_1/job_1', 'job_1/../../../tenant-a', '%2F', 'job_1%2Fjob_1', '*']) {
        await b.create(`v${randomBytes(4).toString('hex')}`, { jobId: value });
        assert.deepEqual((await a.findBy('jobId', value)).records, []);
      }
      assert.equal((await b.findBy('jobId', 'job_1/job_1')).records.length, 1);
      // A cursor from tenant A's listing, used by tenant B, pages B's own records only.
      for (let index = 0; index < 4; index += 1) await a.create(`a_${index}`, { jobId: 'shared' });
      const pageA = await a.list({ limit: 2 });
      assert.ok(pageA.cursor);
      const pageB = await b.list({ limit: 50, cursor: pageA.cursor });
      for (const record of pageB.records) assert.ok(record.body['jobId'] !== 'shared');
      const foundB = await b.findBy('jobId', 'shared', { cursor: pageA.cursor });
      assert.deepEqual(foundB.records, []);
      // Forged cursors are rejected, not interpreted.
      for (const cursor of [
        'Li4vLi4v',
        '../',
        'not a cursor',
        Buffer.from('../x').toString('base64url'),
      ]) {
        await assert.rejects(b.list({ cursor }), StorageError);
      }
    });

    test('per-tenant caps and pages are per tenant', async ({ adapter }, p) => {
      const { a, b } = stores(adapter, p);
      for (let index = 0; index < 5; index += 1)
        await a.create(`r${index}`, { jobId: `j${index}` });
      await assert.rejects(
        a.create('r5', { jobId: 'j5' }),
        (error: unknown) => error instanceof StorageError && error.code === 'record_limit',
      );
      // Tenant A at its cap does not limit tenant B.
      await b.create('r0', { jobId: 'j0' });
      const first = await a.list({ limit: 3 });
      assert.equal(first.records.length, 3);
      const second = await a.list({ limit: 3, cursor: first.cursor });
      assert.deepEqual(
        [...first.records, ...second.records].map((record) => record.id),
        ['r0', 'r1', 'r2', 'r3', 'r4'],
      );
      assert.equal(second.cursor, undefined);
    });
  });
}

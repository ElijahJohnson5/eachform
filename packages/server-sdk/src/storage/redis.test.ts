// The Redis adapter against the compose Redis (infra/compose.redis.yml). Needs
// `mise run storage:redis:up`; runs in `mise run storage:test` (EACHFORM_STORAGE_TEST=1) and is
// skipped in the plain unit test run. Every test gets its own key prefix, deleted afterwards.

import { randomBytes } from 'node:crypto';

import { createClient } from 'redis';
import { describe, expect, it } from 'vitest';

import { describeStorageAdapter } from './conformance.ts';
import { redisStore } from './redis.ts';

const enabled = process.env['EACHFORM_STORAGE_TEST'] === '1';

function redisUrl(): string {
  const url = process.env['STORAGE_TEST_REDIS_URL'];
  if (url === undefined || url === '') {
    throw new Error('STORAGE_TEST_REDIS_URL is not set (mise run storage:test)');
  }
  return url;
}

async function connect() {
  const client = createClient({ url: redisUrl() });
  client.on('error', () => undefined);
  await client.connect();
  return client;
}

async function dropPrefix(
  client: Awaited<ReturnType<typeof connect>>,
  prefix: string,
): Promise<void> {
  await client.del([`${prefix}:v`, `${prefix}:n`, `${prefix}:k`]);
  // Tenant shards (`<prefix>:{<tag>}:…`).
  const shards: string[] = [];
  for await (const keys of client.scanIterator({ MATCH: `${prefix}:{*`, COUNT: 100 })) {
    shards.push(...keys);
  }
  if (shards.length > 0) await client.del(shards);
}

describe.skipIf(!enabled)('redis storage adapter', () => {
  describeStorageAdapter(
    'redis',
    async () => {
      const prefix = `{p2s-${randomBytes(6).toString('hex')}}`;
      const clients = [await connect()];
      const first = clients[0];
      if (!first) throw new Error('no client');
      return {
        adapter: redisStore({ client: first, prefix }),
        reopen: async () => {
          const client = await connect();
          clients.push(client);
          return redisStore({ client, prefix });
        },
        cleanup: async () => {
          await dropPrefix(first, prefix);
          await Promise.all(clients.map((client) => client.close()));
        },
      };
    },
    { describe, it },
  );

  describeStorageAdapter(
    'redis (shardByTenant)',
    async () => {
      const prefix = `p2s-${randomBytes(6).toString('hex')}`;
      const clients = [await connect()];
      const first = clients[0];
      if (!first) throw new Error('no client');
      return {
        adapter: redisStore({ client: first, prefix, shardByTenant: true }),
        reopen: async () => {
          const client = await connect();
          clients.push(client);
          return redisStore({ client, prefix, shardByTenant: true });
        },
        cleanup: async () => {
          await dropPrefix(first, prefix);
          await Promise.all(clients.map((client) => client.close()));
        },
      };
    },
    { describe, it },
  );

  describe('redisStore', () => {
    it('puts each tenant in its own cluster hash slot', async () => {
      const client = await connect();
      const prefix = `p2s-${randomBytes(6).toString('hex')}`;
      try {
        const store = redisStore({ client, prefix, shardByTenant: true });
        for (const tenant of ['tenant-a', 'tenant-b']) {
          // oxlint-disable-next-line no-await-in-loop -- one tenant after the other
          await store.commit([
            {
              key: `eachform/v1/app/env/${tenant}/f/c/r/1`,
              value: new Uint8Array([1]),
              expectedVersion: null,
            },
          ]);
        }
        const keys: string[] = [];
        for await (const found of client.scanIterator({ MATCH: `${prefix}:*`, COUNT: 100 })) {
          keys.push(...found);
        }
        const tags = new Set(keys.map((key) => /\{([0-9a-f]+)\}/.exec(key)?.[1]));
        expect(tags.size).toBe(2);
        expect(
          (await store.scan('eachform/v1/app/env/tenant-a/', { limit: 10 })).items,
        ).toHaveLength(1);
      } finally {
        await dropPrefix(client, prefix);
        await client.close();
      }
    });

    it('compares and writes versions as integers, also past 10^14', async () => {
      const client = await connect();
      const prefix = `{p2s-${randomBytes(6).toString('hex')}}`;
      try {
        const store = redisStore({ client, prefix });
        await store.commit([{ key: 'big', value: new Uint8Array([1]), expectedVersion: null }]);
        // As if 10^14 - 1 updates had happened.
        await client.hSet(`${prefix}:n`, 'big', '99999999999999');
        for (const expected of [99_999_999_999_999, 100_000_000_000_000]) {
          // oxlint-disable-next-line no-await-in-loop -- one update after the other
          const result = await store.commit([
            { key: 'big', value: new Uint8Array([2]), expectedVersion: expected },
          ]);
          expect(result).toEqual({ ok: true, versions: [expected + 1] });
        }
        expect(await client.hGet(`${prefix}:n`, 'big')).toBe('100000000000001');
        expect(await store.get('big')).toMatchObject({ version: 100_000_000_000_001 });
      } finally {
        await dropPrefix(client, prefix);
        await client.close();
      }
    });

    it('runs with persistence enabled on the test server', async () => {
      const client = await connect();
      try {
        expect(await client.configGet('appendonly')).toEqual({ appendonly: 'yes' });
      } finally {
        await client.close();
      }
    });

    it('reloads its scripts after SCRIPT FLUSH', async () => {
      const client = await connect();
      const prefix = `{p2s-${randomBytes(6).toString('hex')}}`;
      try {
        const store = redisStore({ client, prefix });
        await store.commit([{ key: 'a', value: new Uint8Array([1]), expectedVersion: null }]);
        await client.scriptFlush();
        expect(await store.get('a')).toEqual({ value: new Uint8Array([1]), version: 1 });
      } finally {
        await dropPrefix(client, prefix);
        await client.close();
      }
    });

    it('keeps different prefixes apart', async () => {
      const client = await connect();
      const one = `{p2s-${randomBytes(6).toString('hex')}}`;
      const two = `{p2s-${randomBytes(6).toString('hex')}}`;
      try {
        await redisStore({ client, prefix: one }).commit([
          { key: 'k', value: new Uint8Array([1]), expectedVersion: null },
        ]);
        expect(await redisStore({ client, prefix: two }).get('k')).toBeNull();
        expect((await redisStore({ client, prefix: two }).scan('', { limit: 10 })).items).toEqual(
          [],
        );
      } finally {
        await dropPrefix(client, one);
        await dropPrefix(client, two);
        await client.close();
      }
    });

    it('needs a client with sendCommand', () => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately invalid input
      expect(() => redisStore({ client: {} as never })).toThrow(TypeError);
    });
  });
});

function op(key: string) {
  return { key, value: new Uint8Array([1]), expectedVersion: null };
}

describe('redisStore shardByTenant routing (no server)', () => {
  const client = {
    sendCommand: () => Promise.reject(new Error('no server in this test')),
  };
  const store = redisStore({ client, shardByTenant: true });

  it('refuses a commit across tenants before sending anything', async () => {
    await expect(
      store.commit([op('eachform/v1/a/e/tenant-a/x'), op('eachform/v1/a/e/tenant-b/x')]),
    ).rejects.toThrow(TypeError);
    // One tenant's keys reach the server (which this fake does not have).
    await expect(
      store.commit([op('eachform/v1/a/e/tenant-a/x'), op('eachform/v1/a/e/tenant-a/y')]),
    ).rejects.toThrow('no server');
  });

  it.each(['', 'eachform/', 'eachform/v1/a/e/', 'eachform/v1/a/e/tenant'])(
    'refuses a scan of %j, which several tenants may share',
    async (prefix) => {
      await expect(store.scan(prefix, { limit: 1 })).rejects.toThrow(RangeError);
    },
  );

  it('refuses a prefix with a hash tag', () => {
    expect(() => redisStore({ client, prefix: '{x}', shardByTenant: true })).toThrow(TypeError);
  });
});

// The Redis adapter against the compose Redis (infra/compose.redis.yml). Needs
// `mise run storage:redis:up`; runs in `mise run storage:test` (ADAPTIVE_STORAGE_TEST=1) and is
// skipped in the plain unit test run. Every test gets its own key prefix, deleted afterwards.

import { randomBytes } from 'node:crypto';

import { createClient } from 'redis';
import { describe, expect, it } from 'vitest';

import { describeStorageAdapter } from './conformance.ts';
import { redisStore } from './redis.ts';

const enabled = process.env['ADAPTIVE_STORAGE_TEST'] === '1';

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

  describe('redisStore', () => {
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

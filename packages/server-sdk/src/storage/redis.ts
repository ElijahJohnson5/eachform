/**
 * `@eachform/server/storage/redis`: feature storage in Redis through the host's own client
 * (node-redis, `redis` ≥ 6.3, an optional peer dependency; nothing here imports it).
 *
 * ```ts
 * import { createClient } from 'redis';
 * import { redisStore } from '@eachform/server/storage/redis';
 *
 * const client = await createClient({ url: process.env.REDIS_URL }).connect();
 * const storage = redisStore({ client, prefix: '{adaptive}' });
 * ```
 *
 * **Durability: Redis keeps data in memory.** Feature data survives a Redis restart only with
 * persistence configured: AOF (`appendonly yes`, ideally `appendfsync always` or `everysec`,
 * which can lose up to one second of writes) and/or RDB snapshots. Without persistence, a
 * restart loses every record. Set `maxmemory-policy noeviction` so Redis never evicts records
 * under memory pressure. Replication is asynchronous: a failover can lose recent writes.
 *
 * Layout: three Redis keys per shard: `…:v` (hash: key → value), `…:n` (hash: key → version as
 * a decimal integer) and `…:k` (sorted set of keys, all score 0, for ordered prefix scans with
 * `ZRANGE BYLEX`). Writes and reads run as Lua scripts, which Redis executes atomically: a batch's
 * version checks and writes cannot interleave with another client's. A Lua script may only touch
 * keys of one hash slot on Redis Cluster, so an atomic commit needs all its keys in one shard.
 *
 * **Sharding (WP-P2R finding 9).** By default every entry lives in one shard, `<prefix>:v|n|k`
 * (the default prefix `{adaptive}` is a cluster hash tag): any batch of keys commits atomically,
 * but all tenants share three Redis keys and one cluster slot, so one CPU serves them all and a
 * noisy tenant slows every other. With `shardByTenant: true` each tenant gets its own shard,
 * `<prefix>:{<tenant tag>}:v|n|k`, spread over the cluster's slots. That keeps every commit the
 * SDK makes atomic, because the SDK only ever commits keys of one tenant together (a record, its
 * index entries and the tenant's count; an action result and its count) and only scans within
 * one tenant. The shard of a key is the hash of its first five `/` segments
 * (`adaptive/v1/<app>/<env>/<tenant>`); keys of any other shape share one default shard. A commit
 * across shards, or a scan whose prefix does not name one tenant but could match several, is a
 * programming error (`TypeError`/`RangeError`), never a silent partial write. Switching an
 * existing deployment between the modes needs a data migration (the Redis keys differ).
 */

import { createHash } from 'node:crypto';

import {
  assertCommitOps,
  assertKey,
  assertScan,
  compareKeys,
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

/** RESP3 blob string type id (node-redis `RESP_TYPES.BLOB_STRING`). */
const BLOB_STRING = 36;

/** The part of a node-redis client the adapter uses (`createClient()` from `redis` ≥ 6.3 fits). */
export interface RedisClientLike {
  sendCommand(
    args: ReadonlyArray<string | Buffer>,
    options?: { readonly typeMapping?: Readonly<Record<number, unknown>> },
  ): Promise<unknown>;
}

/** Options of {@link redisStore}. */
export interface RedisStoreOptions {
  /** A connected client. The adapter never closes it. */
  readonly client: RedisClientLike;
  /**
   * Prefix of the adapter's Redis keys. Default `{adaptive}`; without `shardByTenant`, keep a
   * `{…}` hash tag in it on Redis Cluster so the three keys share a slot. With `shardByTenant`
   * it must not contain `{` or `}` (each shard brings its own hash tag); default `adaptive`.
   */
  readonly prefix?: string;
  /**
   * One shard (three Redis keys in their own cluster slot) per tenant instead of one for all.
   * Default `false`. See the module docs for what it requires.
   */
  readonly shardByTenant?: boolean;
}

const GET_SCRIPT = `
return { redis.call('HGET', KEYS[1], ARGV[1]), redis.call('HGET', KEYS[2], ARGV[1]) }
`;

// ARGV: count, then per op: key, expected version ('' = must not exist), kind ('p' or 'd'), value.
// Every check runs before any write, so a failed check leaves everything unchanged. Versions are
// compared as numbers and written with '%.0f' (exact below 2^53), never with tostring, which
// switches to exponent notation (1e+14) and would make every later check of that key fail.
const COMMIT_SCRIPT = `
local n = tonumber(ARGV[1])
for i = 0, n - 1 do
  local key = ARGV[2 + i * 4]
  local expected = ARGV[3 + i * 4]
  local current = redis.call('HGET', KEYS[2], key)
  if expected == '' then
    if current then return { 0, i } end
  elseif (not current) or tonumber(current) ~= tonumber(expected) then
    return { 0, i }
  end
end
local result = { 1 }
for i = 0, n - 1 do
  local key = ARGV[2 + i * 4]
  local expected = ARGV[3 + i * 4]
  if ARGV[4 + i * 4] == 'd' then
    redis.call('HDEL', KEYS[1], key)
    redis.call('HDEL', KEYS[2], key)
    redis.call('ZREM', KEYS[3], key)
    result[#result + 1] = 0
  else
    local version = 1
    if expected ~= '' then version = tonumber(expected) + 1 end
    redis.call('HSET', KEYS[1], key, ARGV[5 + i * 4])
    redis.call('HSET', KEYS[2], key, string.format('%.0f', version))
    redis.call('ZADD', KEYS[3], 0, key)
    result[#result + 1] = version
  end
end
return result
`;

// ARGV: min, max (ZRANGE BYLEX bounds), count.
const SCAN_SCRIPT = `
local keys = redis.call('ZRANGE', KEYS[3], ARGV[1], ARGV[2], 'BYLEX', 'LIMIT', 0, tonumber(ARGV[3]))
local result = {}
for _, key in ipairs(keys) do
  result[#result + 1] = key
  result[#result + 1] = redis.call('HGET', KEYS[1], key)
  result[#result + 1] = redis.call('HGET', KEYS[2], key)
end
return result
`;

interface Script {
  readonly source: string;
  /** SHA-1 of the source: Redis's script cache id (an identifier, not a security measure). */
  readonly sha: string;
}

function script(source: string): Script {
  return { source, sha: createHash('sha1').update(source).digest('hex') };
}

const SCRIPTS = {
  get: script(GET_SCRIPT),
  commit: script(COMMIT_SCRIPT),
  scan: script(SCAN_SCRIPT),
};

function bytes(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new TypeError('unexpected Redis reply');
  return new Uint8Array(value);
}

function text(value: unknown): string {
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  if (typeof value === 'string') return value;
  throw new TypeError('unexpected Redis reply');
}

/** The SDK's key layout: `adaptive/v1/<app>/<env>/<tenant>` then `/` or the end. */
const TENANT_KEY = /^(adaptive\/v1\/[^/]+\/[^/]+\/[^/]+)(?:\/|$)/;

/** A short, brace-free hash tag for one tenant's shard. */
function shardTag(tenantPrefix: string): string {
  return createHash('sha256').update(tenantPrefix).digest('hex').slice(0, 20);
}

/** The shard tag of a key: its tenant's, or `_` for keys outside the SDK's tenant layout. */
function keyShard(key: string): string {
  const match = TENANT_KEY.exec(key);
  return match?.[1] === undefined ? '_' : shardTag(match[1]);
}

/**
 * The one shard every key with `prefix` lives in.
 *
 * @throws {RangeError} when keys with `prefix` may live in several shards
 */
function prefixShard(prefix: string): string {
  const match = TENANT_KEY.exec(prefix);
  // The prefix names one tenant and continues past it: every key with it is that tenant's.
  if (match?.[1] !== undefined && prefix.length > match[1].length) return shardTag(match[1]);
  // A prefix that SDK-layout keys of several tenants may share cannot be served by one shard.
  if ('adaptive/v1/'.startsWith(prefix) || prefix.startsWith('adaptive/v1/')) {
    throw new RangeError('with shardByTenant, a scan must stay within one tenant');
  }
  return '_';
}

function version(value: unknown): number {
  const parsed = Number(text(value));
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new TypeError('unexpected Redis reply');
  return parsed;
}

/** Creates the Redis adapter on the host's connected client. */
export function redisStore(options: RedisStoreOptions): StorageAdapter {
  const { client } = options;
  if (typeof client?.sendCommand !== 'function') {
    throw new TypeError('client must be a connected node-redis client');
  }
  const sharded = options.shardByTenant ?? false;
  if (typeof sharded !== 'boolean') throw new TypeError('shardByTenant must be a boolean');
  // Stored identity, not a missed rename: existing Redis keys use the `adaptive` prefix.
  const prefix = options.prefix ?? (sharded ? 'adaptive' : '{adaptive}');
  if (typeof prefix !== 'string' || prefix.length === 0 || prefix.length > 128) {
    throw new TypeError('prefix must be a string of 1 to 128 characters');
  }
  if (sharded && /[{}]/.test(prefix)) {
    throw new TypeError('with shardByTenant, prefix must not contain a {hash tag}');
  }
  /** The three Redis keys of a shard. */
  const shardKeys = (tag: string): readonly string[] => {
    const base = sharded ? `${prefix}:{${tag}}` : prefix;
    return [`${base}:v`, `${base}:n`, `${base}:k`];
  };
  const typeMapping = { [BLOB_STRING]: Buffer };

  const run = async (
    which: Script,
    keys: readonly string[],
    args: readonly (string | Buffer)[],
  ): Promise<unknown> => {
    const tail = [String(keys.length), ...keys, ...args];
    try {
      return await client.sendCommand(['EVALSHA', which.sha, ...tail], { typeMapping });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('NOSCRIPT')) throw error;
      // First use on this server (or after SCRIPT FLUSH): send the source once.
      return client.sendCommand(['EVAL', which.source, ...tail], { typeMapping });
    }
  };

  return {
    async get(key: string): Promise<StoredEntry | null> {
      assertKey(key);
      const reply = await run(SCRIPTS.get, shardKeys(sharded ? keyShard(key) : ''), [key]);
      if (!Array.isArray(reply)) throw new TypeError('unexpected Redis reply');
      const [value, current] = reply as unknown[];
      if (value === null || value === undefined) return null;
      return { value: bytes(value), version: version(current) };
    },

    async commit(ops: readonly CommitOp[]): Promise<CommitResult> {
      assertCommitOps(ops);
      let tag = '';
      if (sharded) {
        const tags = new Set(ops.map((op) => keyShard(op.key)));
        if (tags.size > 1) {
          throw new TypeError('with shardByTenant, one commit may only hold keys of one tenant');
        }
        tag = [...tags][0] ?? '_';
      }
      const args: (string | Buffer)[] = [String(ops.length)];
      for (const op of ops) {
        args.push(
          op.key,
          op.expectedVersion === null ? '' : String(op.expectedVersion),
          op.value === null ? 'd' : 'p',
          op.value === null
            ? ''
            : Buffer.from(op.value.buffer, op.value.byteOffset, op.value.byteLength),
        );
      }
      const reply = await run(SCRIPTS.commit, shardKeys(tag), args);
      const numbers: unknown[] = Array.isArray(reply) ? reply : [];
      if (numbers.length === 0 || !numbers.every((item) => typeof item === 'number')) {
        throw new TypeError('unexpected Redis reply');
      }
      const [ok, ...rest] = numbers.filter((item) => typeof item === 'number');
      if (ok !== 1) return { ok: false, conflictIndex: rest[0] ?? 0 };
      return { ok: true, versions: rest };
    },

    async scan(scanPrefix: string, scanOptions: ScanOptions): Promise<ScanPage> {
      assertScan(scanPrefix, scanOptions);
      const keys = shardKeys(sharded ? prefixShard(scanPrefix) : '');
      const upper = prefixUpperBound(scanPrefix);
      const { after } = scanOptions;
      let min: string;
      if (after !== undefined && compareKeys(after, scanPrefix) >= 0) min = `(${after}`;
      else min = scanPrefix === '' ? '-' : `[${scanPrefix}`;
      const max = upper === undefined ? '+' : `(${upper}`;
      const reply = await run(SCRIPTS.scan, keys, [min, max, String(scanOptions.limit + 1)]);
      if (!Array.isArray(reply) || reply.length % 3 !== 0) {
        throw new TypeError('unexpected Redis reply');
      }
      const rows: (StoredEntry & { key: string })[] = [];
      for (let index = 0; index < reply.length; index += 3) {
        rows.push({
          key: text(reply[index]),
          value: bytes(reply[index + 1]),
          version: version(reply[index + 2]),
        });
      }
      const items = rows.slice(0, scanOptions.limit);
      const last = items.at(-1);
      return rows.length > scanOptions.limit && last ? { items, next: last.key } : { items };
    },
  };
}

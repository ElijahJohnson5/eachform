/* oxlint-disable no-await-in-loop -- storage tests build state step by step; the order of
   writes is what they check. */

import type { CollectionDefinition, FeatureStorage } from '@adaptive/protocol';
import { describe, expect, it } from 'vitest';

import { safeLogger } from '../logger.ts';
import { wallBound } from '../test-clock.ts';
import type { StorageAdapter } from './adapter.ts';
import { StorageConflictError, StorageError } from './errors.ts';
import { StorageService, regexKeyword } from './feature-store.ts';
import type { FeatureStorageTarget } from './feature-store.ts';
import { schemaRegistryKey } from './keys.ts';
import { memoryStore } from './memory.ts';
import type { MemoryStore } from './memory.ts';

const SCOPE = { appId: 'app_fieldservice', environment: 'test' };
const CONTEXT_A = { tenantId: 'tenant-a', actor: { id: 'user-1', roles: ['tech'] } };
const CONTEXT_B = { tenantId: 'tenant-b', actor: { id: 'user-9', roles: [] } };

const V1_PROPERTIES = {
  jobId: { type: 'string', maxLength: 64 },
  photos: { type: 'boolean' },
  count: { type: 'integer' },
} as const;

const INSPECTIONS_V1: CollectionDefinition = {
  version: 1,
  record: {
    type: 'object',
    additionalProperties: false,
    required: ['jobId'],
    properties: V1_PROPERTIES,
  },
  indexes: ['jobId', 'photos'],
  maxRecordBytes: 256,
  maxRecordsPerTenant: 100,
};

const INSPECTIONS_V2: CollectionDefinition = {
  ...INSPECTIONS_V1,
  version: 2,
  record: {
    ...INSPECTIONS_V1.record,
    properties: {
      ...V1_PROPERTIES,
      wiring: { type: 'boolean' },
    },
  },
};

function feature(
  collections: Record<string, CollectionDefinition> = { inspections: INSPECTIONS_V1 },
  grantedCollections?: readonly string[],
): FeatureStorageTarget {
  const storage: FeatureStorage = { protocol: 1, collections };
  return {
    id: 'installation-compliance',
    storage,
    ...(grantedCollections ? { grantedCollections } : {}),
  };
}

interface Logged {
  level: string;
  event: string;
  fields: Record<string, unknown>;
}

function setup(adapter: StorageAdapter = memoryStore()) {
  const logs: Logged[] = [];
  let clock = Date.parse('2026-12-01T10:00:00.000Z');
  const record =
    (level: string) =>
    (event: string, fields: Record<string, unknown>): void => {
      logs.push({ level, event, fields });
    };
  const service = new StorageService({
    adapter,
    scope: SCOPE,
    logger: safeLogger({ info: record('info'), warn: record('warn'), error: record('error') }),
    now: () => {
      clock += 1000;
      return new Date(clock);
    },
  });
  return { service, logs, adapter };
}

/** A target with a malformed declaration, as a buggy or hostile resolution might carry. */
function malformed(storage: unknown, id = 'installation-compliance'): FeatureStorageTarget {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately invalid input
  return { id, storage } as unknown as FeatureStorageTarget;
}

const code = (expected: string) => (error: unknown) =>
  error instanceof StorageError && error.code === expected;

describe('feature store records', () => {
  it('creates, reads and updates with system fields and optimistic versions', async () => {
    const { service } = setup();
    const store = service.featureStore(CONTEXT_A, feature()).collection('inspections');
    const created = await store.create('job_1', { jobId: 'job_1', photos: false });
    expect(created).toEqual({
      id: 'job_1',
      version: 1,
      createdAt: '2026-12-01T10:00:01.000Z',
      updatedAt: '2026-12-01T10:00:01.000Z',
      updatedBy: 'user-1',
      schemaVersion: 1,
      body: { jobId: 'job_1', photos: false },
    });
    expect(await store.get('job_1')).toEqual(created);
    const updated = await store.update(
      'job_1',
      { jobId: 'job_1', photos: true },
      { expectedVersion: 1 },
    );
    expect(updated).toMatchObject({
      version: 2,
      createdAt: created.createdAt,
      updatedAt: '2026-12-01T10:00:02.000Z',
      body: { jobId: 'job_1', photos: true },
    });
    const byOther = service
      .featureStore({ ...CONTEXT_A, actor: { id: 'user-2', roles: [] } }, feature())
      .collection('inspections');
    expect(await byOther.save('job_1', { jobId: 'job_1' }, { expectedVersion: 2 })).toMatchObject({
      version: 3,
      updatedBy: 'user-2',
    });
    expect(await store.get('missing')).toBeNull();
  });

  it('reports conflicts with the current record', async () => {
    const { service } = setup();
    const store = service.featureStore(CONTEXT_A, feature()).collection('inspections');
    await store.save('job_1', { jobId: 'job_1' }, { expectedVersion: null });
    const stale = store.update('job_1', { jobId: 'job_1', photos: true }, { expectedVersion: 7 });
    await expect(stale).rejects.toBeInstanceOf(StorageConflictError);
    await expect(stale).rejects.toMatchObject({ status: 409, current: { version: 1 } });
    await expect(store.create('job_1', { jobId: 'x' })).rejects.toMatchObject({
      code: 'conflict',
      current: { version: 1, body: { jobId: 'job_1' } },
    });
    await expect(
      store.update('nope', { jobId: 'x' }, { expectedVersion: 1 }),
    ).rejects.toMatchObject({ code: 'conflict', current: null });
  });

  it('lets exactly one of two concurrent updates of the same version win', async () => {
    const { service } = setup();
    const store = service.featureStore(CONTEXT_A, feature()).collection('inspections');
    await store.create('job_1', { jobId: 'job_1' });
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) =>
        store.update('job_1', { jobId: `job_${index}` }, { expectedVersion: 1 }),
      ),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const winner = (await store.get('job_1'))?.body['jobId'];
    // The index holds only the winner's value.
    for (let index = 0; index < 6; index += 1) {
      const found = await store.findBy('jobId', `job_${index}`);
      expect(found.records.length).toBe(`job_${index}` === winner ? 1 : 0);
    }
  });

  it('validates bodies against the schema and the size limit, naming paths, not values', async () => {
    const { service } = setup();
    const store = service.featureStore(CONTEXT_A, feature()).collection('inspections');
    await expect(store.create('a', { jobId: 'a', unknown: 'secret-value' })).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof StorageError &&
        error.code === 'invalid_record' &&
        error.status === 422 &&
        !JSON.stringify(error.details).includes('secret-value'),
    );
    await expect(store.create('a', { photos: true })).rejects.toSatisfy(code('invalid_record'));
    await expect(store.create('a', { jobId: 7 })).rejects.toSatisfy(code('invalid_record'));
    await expect(store.create('a', ['jobId'])).rejects.toSatisfy(code('invalid_record'));
    await expect(store.create('a', { jobId: 'a', count: Number.NaN })).rejects.toSatisfy(
      code('invalid_record'),
    );
    await expect(
      store.create('a', { jobId: 'a'.repeat(64), count: 1e300, photos: true, x: 1 }),
    ).rejects.toSatisfy(code('invalid_record'));
    // 256 bytes is the declared limit; the schema allows up to 64 characters of jobId, so pad
    // with a wide character to cross it.
    await expect(store.create('a', { jobId: '😀'.repeat(64) })).rejects.toSatisfy(
      code('record_too_large'),
    );
    await expect(store.create('a', { jobId: '\uD800' })).rejects.toSatisfy(code('invalid_record'));
    expect(await store.list()).toEqual({ records: [] });
  });

  it('rejects invalid ids, page sizes, cursors and queries', async () => {
    const { service } = setup();
    const store = service.featureStore(CONTEXT_A, feature()).collection('inspections');
    for (const id of ['', 'a/b', '../x', 'x'.repeat(65), 'é']) {
      await expect(store.get(id)).rejects.toSatisfy(code('invalid_id'));
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a caller bypassing the types
    await expect(store.get(42 as unknown as string)).rejects.toSatisfy(code('invalid_id'));
    for (const limit of [0, 51, 1.5, -1]) {
      await expect(store.list({ limit })).rejects.toSatisfy(code('invalid_query'));
    }
    await expect(store.list({ cursor: '!!' })).rejects.toSatisfy(code('invalid_query'));
    await expect(store.findBy('count', 1)).rejects.toSatisfy(code('invalid_query'));
    await expect(store.findBy('jobId', 1)).rejects.toSatisfy(code('invalid_query'));
    await expect(store.findBy('photos', 'true')).rejects.toSatisfy(code('invalid_query'));
    await expect(store.update('a', { jobId: 'a' }, { expectedVersion: 0 })).rejects.toSatisfy(
      code('invalid_query'),
    );
    await expect(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a caller bypassing the types
      store.save('a', { jobId: 'a' }, { expectedVersion: undefined as unknown as null }),
    ).rejects.toSatisfy(code('invalid_query'));
  });

  it('lists and finds by index in id order, at most 50 per page', async () => {
    const { service } = setup();
    const store = service.featureStore(CONTEXT_A, feature()).collection('inspections');
    for (let index = 59; index >= 0; index -= 1) {
      const id = `r${String(index).padStart(2, '0')}`;
      await store.create(id, { jobId: index % 2 === 0 ? 'even' : 'odd', photos: index < 10 });
    }
    const first = await store.list({ limit: 50 });
    expect(first.records).toHaveLength(50);
    expect(first.records[0]?.id).toBe('r00');
    const second = await store.list({ limit: 50, cursor: first.cursor });
    expect(second.records.map((record) => record.id)).toEqual(
      Array.from({ length: 10 }, (_, index) => `r${50 + index}`),
    );
    expect(second.cursor).toBeUndefined();
    expect((await store.list()).records).toHaveLength(20);

    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await store.findBy('jobId', 'even', { limit: 7, cursor });
      ids.push(...page.records.map((record) => record.id));
      cursor = page.cursor;
    } while (cursor !== undefined);
    expect(ids).toEqual(
      Array.from({ length: 30 }, (_, index) => `r${String(index * 2).padStart(2, '0')}`),
    );
    expect((await store.findBy('photos', true, { limit: 50 })).records).toHaveLength(10);
    expect((await store.findBy('photos', false, { limit: 50 })).records).toHaveLength(50);
  });

  it('moves index entries in the same commit as the record', async () => {
    const adapter = memoryStore();
    const { service } = setup(adapter);
    const store = service.featureStore(CONTEXT_A, feature()).collection('inspections');
    await store.create('job_1', { jobId: 'before', photos: true });
    await store.update('job_1', { jobId: 'after' }, { expectedVersion: 1 });
    expect((await store.findBy('jobId', 'before')).records).toEqual([]);
    expect((await store.findBy('jobId', 'after')).records.map((record) => record.id)).toEqual([
      'job_1',
    ]);
    expect((await store.findBy('photos', true)).records).toEqual([]);
    const indexKeys = adapter.keys().filter((key) => key.includes('/i/'));
    expect(indexKeys).toEqual([
      'adaptive/v1/app_fieldservice/test/tenant-a/installation-compliance/inspections/i/jobId/s.after/job_1',
    ]);
  });

  it('indexes long strings by hash and still returns only exact matches', async () => {
    const { service } = setup();
    const collection = {
      ...INSPECTIONS_V1,
      record: {
        ...INSPECTIONS_V1.record,
        properties: { jobId: { type: 'string', maxLength: 2000 } as const },
      },
      indexes: ['jobId'],
      maxRecordBytes: 8192,
    };
    const store = service
      .featureStore(CONTEXT_A, feature({ notes: collection }))
      .collection('notes');
    const long = 'x'.repeat(1500);
    await store.create('a', { jobId: long });
    await store.create('b', { jobId: `${long}y` });
    expect((await store.findBy('jobId', long)).records.map((record) => record.id)).toEqual(['a']);
  });

  it('enforces the per-tenant record cap under concurrent creates', async () => {
    const { service } = setup();
    const capped = { ...INSPECTIONS_V1, maxRecordsPerTenant: 5 };
    const store = service
      .featureStore(CONTEXT_A, feature({ inspections: capped }))
      .collection('inspections');
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, index) => store.create(`r${index}`, { jobId: `j${index}` })),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(5);
    const reasons = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    expect(reasons).toHaveLength(7);
    expect(reasons.every(code('record_limit'))).toBe(true);
    expect((await store.list()).records).toHaveLength(5);
  });

  it('fails closed on a stored value it did not write', async () => {
    const adapter = memoryStore();
    const { service, logs } = setup(adapter);
    const store = service.featureStore(CONTEXT_A, feature()).collection('inspections');
    await store.create('job_1', { jobId: 'job_1' });
    const key = adapter.keys().find((candidate) => candidate.endsWith('/r/job_1')) ?? '';
    const current = await adapter.get(key);
    await adapter.commit([
      {
        key,
        value: new TextEncoder().encode('{"id":"other"}'),
        expectedVersion: current?.version ?? null,
      },
    ]);
    await expect(store.get('job_1')).rejects.toSatisfy(code('corrupt_record'));
    expect(logs.some((log) => log.event === 'adaptive.storage.corrupt_record')).toBe(true);
  });
});

describe('feature store access rules', () => {
  it('only opens declared and granted collections', () => {
    const { service } = setup();
    const both = { inspections: INSPECTIONS_V1, drafts: INSPECTIONS_V1 };
    const store = service.featureStore(CONTEXT_A, feature(both, ['inspections']));
    expect(store.collection('inspections').name).toBe('inspections');
    expect(() => store.collection('drafts')).toThrow(
      expect.objectContaining({ code: 'collection_not_granted', status: 403 }),
    );
    expect(() => store.collection('other')).toThrow(
      expect.objectContaining({ code: 'collection_not_declared' }),
    );
    expect(() => store.collection('__proto__')).toThrow(
      expect.objectContaining({ code: 'collection_not_declared' }),
    );
    expect(() => store.collection('toString')).toThrow(
      expect.objectContaining({ code: 'collection_not_declared' }),
    );
  });

  it('needs a trusted tenant and actor', () => {
    const { service } = setup();
    for (const context of [
      { tenantId: '', actor: { id: 'u', roles: [] } },
      { tenantId: 'tenant a', actor: { id: 'u', roles: [] } },
      { tenantId: 'tenant-a', actor: { id: '', roles: [] } },
      { tenantId: 'tenant-a' },
      null,
    ]) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately invalid input
      expect(() => service.featureStore(context as unknown as typeof CONTEXT_A, feature())).toThrow(
        expect.objectContaining({ code: 'invalid_context' }),
      );
    }
  });

  it('rejects malformed declarations', async () => {
    const { service } = setup();
    for (const target of [
      malformed({ protocol: 2, collections: {} }),
      malformed({ protocol: 1 }),
      malformed({ protocol: 1, collections: { Bad: INSPECTIONS_V1 } }),
      malformed({
        protocol: 1,
        collections: Object.fromEntries(
          Array.from({ length: 17 }, (_, i) => [`c${i}`, INSPECTIONS_V1]),
        ),
      }),
      malformed({ protocol: 1, collections: {} }, '../x'),
    ]) {
      expect(() => service.featureStore(CONTEXT_A, target)).toThrow(
        expect.objectContaining({ code: 'invalid_declaration' }),
      );
    }
    const invalidCollections: unknown[] = [
      { ...INSPECTIONS_V1, version: 0 },
      { ...INSPECTIONS_V1, record: { type: 'object', properties: {} } },
      { ...INSPECTIONS_V1, record: { type: 'array' } },
      { ...INSPECTIONS_V1, indexes: ['missing'] },
      { ...INSPECTIONS_V1, indexes: ['jobId', 'jobId'] },
      { ...INSPECTIONS_V1, indexes: ['a', 'b', 'c', 'd', 'e'] },
      { ...INSPECTIONS_V1, maxRecordBytes: 65537 },
      { ...INSPECTIONS_V1, maxRecordsPerTenant: 0 },
      {
        ...INSPECTIONS_V1,
        record: { ...INSPECTIONS_V1.record, description: 'x'.repeat(33 * 1024) },
      },
      {
        ...INSPECTIONS_V1,
        record: { ...INSPECTIONS_V1.record, properties: { tags: { type: 'array' } } },
        indexes: ['tags'],
      },
      { ...INSPECTIONS_V1, record: { ...INSPECTIONS_V1.record, $ref: 'https://example.com/x' } },
    ];
    for (const collection of invalidCollections) {
      const store = service
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately invalid input
        .featureStore(CONTEXT_A, feature({ inspections: collection as CollectionDefinition }))
        .collection('inspections');
      await expect(store.get('a')).rejects.toSatisfy(code('invalid_declaration'));
    }
  });

  // WP-P2R finding 1: a feature-supplied regular expression would run on V8's backtracking
  // engine, on the host's event loop, against values any signed-in user submits.
  it.each([
    ['pattern', { notes: { type: 'string', pattern: '^(a+)+$' } }, {}],
    [
      'a nested pattern',
      {
        address: {
          type: 'object',
          additionalProperties: false,
          properties: { street: { type: 'string', pattern: '^(a|aa)+$' } },
        },
      },
      {},
    ],
    [
      'an array item pattern',
      { tags: { type: 'array', items: { type: 'string', pattern: 'x' } } },
      {},
    ],
    ['format', { email: { type: 'string', format: 'email' } }, {}],
    ['propertyNames', { notes: { type: 'string' } }, { propertyNames: { pattern: '^(a+)+$' } }],
    ['patternProperties', { notes: { type: 'string' } }, { patternProperties: { '^x': {} } }],
  ])('refuses a record schema with %s before compiling it', async (_, properties, extra) => {
    const { service } = setup();
    const collection = {
      ...INSPECTIONS_V1,
      indexes: [],
      record: { ...INSPECTIONS_V1.record, required: [], properties, ...extra },
    };
    const store = service
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately invalid input
      .featureStore(CONTEXT_A, feature({ inspections: collection as CollectionDefinition }))
      .collection('inspections');
    const started = performance.now();
    await expect(store.validate({ notes: `${'a'.repeat(40)}!` })).rejects.toSatisfy(
      code('invalid_declaration'),
    );
    // Refused as a declaration before compiling; the 1 s bound is the strict suite's.
    expect(performance.now() - started).toBeLessThan(wallBound(1000));
  });

  it('finds regular-expression keywords anywhere, but not field names that spell one', () => {
    expect(regexKeyword({ properties: { format: { type: 'string' } } })).toBeUndefined();
    expect(regexKeyword({ properties: { pattern: { type: 'boolean' } } })).toBeUndefined();
    expect(regexKeyword({ enum: [{ pattern: 'x' }] })).toBeUndefined();
    expect(
      regexKeyword({ properties: { a: { type: 'array', items: { pattern: '(a+)+' } } } }),
    ).toBe('pattern');
    expect(regexKeyword({ properties: { a: { format: 'regex' } } })).toBe('format');
    expect(regexKeyword({ patternProperties: {} })).toBe('patternProperties');
    expect(regexKeyword({ propertyNames: {} })).toBe('propertyNames');
  });
});

describe('collection schema versions', () => {
  it('keeps data across additive versions and rollbacks', async () => {
    const adapter = memoryStore();
    const { service, logs } = setup(adapter);
    const v1 = service.featureStore(CONTEXT_A, feature()).collection('inspections');
    await v1.create('job_1', { jobId: 'job_1', photos: true });
    // A new feature revision with an additive collection version 2 reads the same record.
    const v2 = setup(adapter).service.featureStore(
      CONTEXT_A,
      feature({ inspections: INSPECTIONS_V2 }),
    );
    const store2 = v2.collection('inspections');
    expect((await store2.get('job_1'))?.body).toEqual({ jobId: 'job_1', photos: true });
    await store2.update(
      'job_1',
      { jobId: 'job_1', photos: true, wiring: true },
      { expectedVersion: 1 },
    );
    expect((await store2.get('job_1'))?.schemaVersion).toBe(2);
    // Rolling the feature back to version 1 keeps the data (it is not rolled back).
    const rolledBack = setup(adapter)
      .service.featureStore(CONTEXT_A, feature())
      .collection('inspections');
    expect((await rolledBack.get('job_1'))?.body).toEqual({
      jobId: 'job_1',
      photos: true,
      wiring: true,
    });
    expect(logs.filter((log) => log.event === 'adaptive.storage.schema_registered')).toHaveLength(
      1,
    );
  });

  it('rejects incompatible versions at first use and checkFeature', async () => {
    const adapter = memoryStore();
    // A write records version 1 in tenant A's registry.
    await setup(adapter)
      .service.featureStore(CONTEXT_A, feature())
      .collection('inspections')
      .create('r1', { jobId: 'job_1' });
    const incompatible: [string, CollectionDefinition][] = [
      [
        'type change',
        {
          ...INSPECTIONS_V2,
          record: {
            ...INSPECTIONS_V1.record,
            properties: {
              ...V1_PROPERTIES,
              photos: { type: 'string' as const },
            },
          },
        },
      ],
      [
        'new required',
        { ...INSPECTIONS_V2, record: { ...INSPECTIONS_V2.record, required: ['jobId', 'wiring'] } },
      ],
      [
        'removal',
        {
          ...INSPECTIONS_V2,
          record: {
            ...INSPECTIONS_V1.record,
            properties: { jobId: { type: 'string', maxLength: 64 }, photos: { type: 'boolean' } },
          },
        },
      ],
      ['index removed', { ...INSPECTIONS_V2, indexes: ['jobId'] }],
      [
        'index on an existing property',
        { ...INSPECTIONS_V2, indexes: ['jobId', 'photos', 'count'] },
      ],
      ['maxRecordBytes decreased', { ...INSPECTIONS_V2, maxRecordBytes: 128 }],
      ['same version, different schema', { ...INSPECTIONS_V2, version: 1 }],
    ];
    for (const [label, collection] of incompatible) {
      const { service, logs } = setup(adapter);
      const target = feature({ inspections: collection });
      const store = service.featureStore(CONTEXT_A, target).collection('inspections');
      const failures = await Promise.allSettled([
        store.get('x'),
        service.checkFeature(CONTEXT_A.tenantId, target),
      ]);
      expect({
        label,
        rejected: failures.map(
          (failure) => failure.status === 'rejected' && code('incompatible_schema')(failure.reason),
        ),
      }).toEqual({ label, rejected: [true, true] });
      expect(logs.some((log) => log.event === 'adaptive.storage.incompatible_schema')).toBe(true);
    }
    // Version 2 may add an index on its new property (no stored record has a value for it), and
    // a rollback to a known version is accepted; any change to a known version is not.
    const { service } = setup(adapter);
    const tenant = CONTEXT_A.tenantId;
    await service.checkFeature(tenant, feature({ inspections: INSPECTIONS_V2 }));
    const v3 = {
      ...INSPECTIONS_V2,
      version: 3,
      record: {
        ...INSPECTIONS_V2.record,
        properties: { ...INSPECTIONS_V2.record.properties, inspector: { type: 'string' as const } },
      },
      indexes: [...INSPECTIONS_V2.indexes, 'inspector'],
    };
    await service.checkFeature(tenant, feature({ inspections: v3 }));
    await expect(service.checkFeature(tenant, feature())).resolves.toBeUndefined();
    await expect(
      service.checkFeature(
        tenant,
        feature({ inspections: { ...INSPECTIONS_V2, version: 2, maxRecordsPerTenant: 5 } }),
      ),
    ).rejects.toSatisfy(code('incompatible_schema'));
    const registry = await adapter.get(
      schemaRegistryKey(SCOPE, tenant, 'installation-compliance', 'inspections'),
    );
    expect(JSON.parse(new TextDecoder().decode(registry?.value))).toMatchObject({
      latest: 3,
      definition: { version: 3, indexes: ['jobId', 'photos', 'inspector'] },
    });
  });

  it('keeps tenants and environments apart in the registry', async () => {
    const adapter = memoryStore();
    const { service } = setup(adapter);
    await service.featureStore(CONTEXT_A, feature()).collection('inspections').create('r1', {
      jobId: 'job_1',
    });
    const bad = { ...INSPECTIONS_V2, version: 1 };
    await expect(
      service
        .featureStore(CONTEXT_A, feature({ inspections: bad }))
        .collection('inspections')
        .get('x'),
    ).rejects.toSatisfy(code('incompatible_schema'));
    // Tenant B's records were never written under tenant A's versions: its own registry decides
    // (WP-P2R finding 6: one tenant's history never locks out another).
    await expect(
      service
        .featureStore(CONTEXT_B, feature({ inspections: bad }))
        .collection('inspections')
        .get('x'),
    ).resolves.toBeNull();
    // Another environment has its own registry.
    const other = new StorageService({
      adapter,
      scope: { ...SCOPE, environment: 'staging' },
      logger: safeLogger({ warn: () => undefined, error: () => undefined }),
    });
    await expect(
      other
        .featureStore(CONTEXT_B, feature({ inspections: bad }))
        .collection('inspections')
        .get('x'),
    ).resolves.toBeNull();
  });

  it('checks the registry once per collection version and process', async () => {
    const inner: MemoryStore = memoryStore();
    const registryKey = schemaRegistryKey(
      SCOPE,
      CONTEXT_A.tenantId,
      'installation-compliance',
      'inspections',
    );
    let registryReads = 0;
    const counting: StorageAdapter = {
      get: (key) => {
        if (key === registryKey) registryReads += 1;
        return inner.get(key);
      },
      commit: (ops) => inner.commit(ops),
      scan: (prefix, options) => inner.scan(prefix, options),
    };
    const { service } = setup(counting);
    await Promise.all(
      Array.from({ length: 20 }, () =>
        service.featureStore(CONTEXT_A, feature()).collection('inspections').get('x'),
      ),
    );
    // A structurally equal declaration (a new object, as from a new resolution) is no new version.
    await service
      .featureStore(CONTEXT_A, structuredClone(feature()))
      .collection('inspections')
      .get('x');
    expect(registryReads).toBe(1);
  });

  it('records a version only when a record is written under it, never on a read', async () => {
    const adapter = memoryStore();
    const { service, logs } = setup(adapter);
    const key = schemaRegistryKey(
      SCOPE,
      CONTEXT_A.tenantId,
      'installation-compliance',
      'inspections',
    );
    // A forged declaration at the largest version, additive, only rendered: nothing recorded.
    const forged: CollectionDefinition = {
      ...INSPECTIONS_V1,
      version: Number.MAX_SAFE_INTEGER,
      record: {
        ...INSPECTIONS_V1.record,
        properties: { ...V1_PROPERTIES, x: { type: 'boolean' } },
      },
    };
    await service
      .featureStore(CONTEXT_A, feature({ inspections: forged }))
      .collection('inspections')
      .get('r');
    expect(await adapter.get(key)).toBeNull();
    // The genuine version 2 still reads and writes.
    const v2 = service.featureStore(CONTEXT_A, feature({ inspections: INSPECTIONS_V2 }));
    await v2.collection('inspections').create('r1', { jobId: 'job_1', wiring: true });
    expect(await adapter.get(key)).not.toBeNull();
    expect(logs.filter((log) => log.event === 'adaptive.storage.schema_registered')).toHaveLength(
      1,
    );
    // Validation alone (the submit route before it writes) records nothing either.
    await service
      .featureStore(CONTEXT_B, feature({ inspections: forged }))
      .collection('inspections')
      .validate({ jobId: 'j' });
    expect(
      await adapter.get(
        schemaRegistryKey(SCOPE, CONTEXT_B.tenantId, 'installation-compliance', 'inspections'),
      ),
    ).toBeNull();
  });
});

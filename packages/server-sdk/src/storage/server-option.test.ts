import { describe, expect, it } from 'vitest';

import { EachformConfigError } from '../errors.ts';
import { createEachformServer, featureStorage } from '../server.ts';
import { captureLogger } from '../testing.ts';
import type { FeatureStorageTarget } from './feature-store.ts';
import { memoryStore } from './memory.ts';

const FEATURE: FeatureStorageTarget = {
  id: 'installation-compliance',
  storage: {
    protocol: 1,
    collections: {
      inspections: {
        version: 1,
        record: {
          type: 'object',
          additionalProperties: false,
          properties: { photos: { type: 'boolean' } },
        },
        indexes: [],
        maxRecordBytes: 1024,
        maxRecordsPerTenant: 100,
      },
    },
  },
};

const CONTEXT = { tenantId: 'tenant-a', actor: { id: 'user-1', roles: [] } };

describe('createEachformServer({ storage })', () => {
  it('scopes feature storage to the server app and environment', async () => {
    const adapter = memoryStore();
    const options = { appId: 'app_fieldservice', logger: captureLogger().logger, storage: adapter };
    const production = createEachformServer({ ...options, environment: 'production' });
    const staging = createEachformServer({ ...options, environment: 'staging' });
    const store = featureStorage(production)
      ?.featureStore(CONTEXT, FEATURE)
      .collection('inspections');
    await store?.create('job_1', { photos: true });
    expect(adapter.keys()).toContain(
      'eachform/v1/app_fieldservice/production/tenant-a/installation-compliance/inspections/r/job_1',
    );
    const other = featureStorage(staging)?.featureStore(CONTEXT, FEATURE).collection('inspections');
    expect(await other?.get('job_1')).toBeNull();
  });

  it('has no storage without an adapter', () => {
    const server = createEachformServer({
      appId: 'app',
      environment: 'test',
      logger: captureLogger().logger,
    });
    expect(featureStorage(server)).toBeUndefined();
  });

  it('rejects something that is not an adapter', () => {
    for (const storage of [{}, { get: () => null }, 'postgres', null]) {
      expect(() =>
        createEachformServer({
          appId: 'app',
          environment: 'test',
          logger: captureLogger().logger,
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately invalid input
          storage: storage as never,
        }),
      ).toThrow(EachformConfigError);
    }
  });

  it('never exposes the adapter on the server object', () => {
    const server = createEachformServer({
      appId: 'app',
      environment: 'test',
      logger: captureLogger().logger,
      storage: memoryStore(),
    });
    expect(JSON.stringify(server)).not.toContain('storage');
    expect(Object.keys(server)).not.toContain('storage');
  });
});

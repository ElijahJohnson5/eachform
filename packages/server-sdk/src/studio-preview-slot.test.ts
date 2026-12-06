/**
 * Live previews of a draft's panel in a host slot (Studio "Add something here"): read as the
 * admin through the slot's access classes and resource allowlist, with the slot's context; never
 * for a slot without access classes, and never another tenant's records.
 */

import type { CollectionDefinition, FeatureStorage, UiTree } from '@eachform/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import type { AccessAuthorizeArgs } from './registry.ts';
import { createEachformServer, featureStorage } from './server.ts';
import type { EachformServer } from './server.ts';
import { memoryStore } from './storage/memory.ts';
import type { StudioPreviewPage, StudioPreviewRequest } from './studio-preview.ts';
import { captureLogger } from './testing.ts';
import type { CapturingLogger } from './testing.ts';

const FEATURE = 'job-kit';
const SLOT = 'job.details.sidebar';
const ADMIN: TrustedContext = { tenantId: 'tenant-a', actor: { id: 'u_admin', roles: ['admin'] } };

const KIT: CollectionDefinition = {
  version: 1,
  record: {
    type: 'object',
    additionalProperties: false,
    required: ['item', 'jobId'],
    properties: {
      item: { type: 'string', minLength: 1, maxLength: 120 },
      jobId: { type: 'string', maxLength: 128 },
    },
  },
  indexes: ['jobId'],
  maxRecordBytes: 2048,
  maxRecordsPerTenant: 1000,
  access: { class: 'job-anchored', anchor: 'jobId' },
};
const INSTALLED: FeatureStorage = { protocol: 1, collections: { kit: KIT } };

const PANEL_TREE: UiTree = {
  protocol: 1,
  data: {
    job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } },
    view: { query: { collection: 'kit', where: { jobId: { bind: 'slot.jobId' } } } },
  },
  root: {
    type: 'stack',
    children: [
      { type: 'text', value: { bind: 'data.job.title' } },
      {
        type: 'list',
        items: { bind: 'data.view.items' },
        item: { type: 'text', value: { bind: 'item.body.item' } },
      },
    ],
  },
};

const PANEL: StudioPreviewPage = {
  feature: FEATURE,
  id: 'job-kit',
  slug: 'job-kit',
  title: 'Equipment on this job',
  surface: SLOT,
  audience: null,
  tree: PANEL_TREE,
};

let session: TrustedContext | null;
let capture: CapturingLogger;
let access: ReturnType<typeof vi.fn<(args: AccessAuthorizeArgs) => boolean>>;

function build(slotClasses: boolean): EachformServer {
  const server = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    resolveContext: () => session,
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    logger: capture.logger,
    slotRoute: { allowedOrigins: ['http://app.test'] },
    storage: memoryStore(),
  });
  server.resource('jobs.get', {
    version: '1.0.0',
    description: 'One job.',
    input: z.strictObject({ jobId: z.string() }),
    output: z.strictObject({ title: z.string() }),
    permissions: ['jobs.read'],
    authorize: ({ input, tenantId }) => tenantId === 'tenant-a' && input.jobId === 'job_1',
    resolve: () => ({ title: 'Roof inverter swap' }),
    catalog: { authorable: true },
  });
  server.slot(SLOT, {
    version: '1.0.0',
    description: 'Sidebar of the job page.',
    context: z.strictObject({ jobId: z.string().min(1).max(128) }),
    permissions: ['jobs.read'],
    resources: ['jobs.get'],
    ...(slotClasses
      ? {
          accessClasses: {
            'job-anchored': {
              description: 'Records about a job follow the job.',
              anchor: { entity: 'job', context: 'jobId' },
              operations: ['read', 'list'],
              authorize: (args) => access(args),
            },
          },
          catalog: { authorable: true },
        }
      : {}),
  });
  return server;
}

function request(over: Partial<StudioPreviewRequest> = {}): StudioPreviewRequest {
  return {
    request: new Request('http://app.test/api/eachform/studio/authoring'),
    author: ADMIN,
    page: PANEL,
    pageContext: { jobId: 'job_1' },
    installed: INSTALLED,
    signal: new AbortController().signal,
    ...over,
  };
}

async function seed(eachform: EachformServer, tenant: TrustedContext): Promise<void> {
  const store = featureStorage(eachform)?.featureStore(tenant, {
    id: FEATURE,
    storage: INSTALLED,
    grantedCollections: ['kit'],
  });
  await store
    ?.collection('kit')
    .create('kit_1', { item: `Ladder of ${tenant.tenantId}`, jobId: 'job_1' });
  await store?.collection('kit').create('kit_2', { item: 'Elsewhere', jobId: 'job_2' });
}

beforeEach(() => {
  session = ADMIN;
  capture = captureLogger();
  access = vi.fn<(args: AccessAuthorizeArgs) => boolean>(
    (args) => args.tenantId === 'tenant-a' && args.anchor === 'job_1',
  );
});

describe('a draft panel in a slot', () => {
  it('previews with this job’s records through the slot’s class, as the admin', async () => {
    const eachform = build(true);
    await seed(eachform, ADMIN);
    await seed(eachform, { tenantId: 'tenant-b', actor: { id: 'u_b', roles: ['admin'] } });
    const result = await eachform.studioPreview(request());
    expect(result).toMatchObject({
      kind: 'ok',
      page: {
        slug: 'job-kit',
        title: 'Equipment on this job',
        panel: {
          data: {
            job: { title: 'Roof inverter swap' },
            view: { items: [{ id: 'kit_1', body: { item: 'Ladder of tenant-a' } }] },
          },
        },
      },
    });
    expect(access).toHaveBeenCalledWith(
      expect.objectContaining({ surface: SLOT, operation: 'list', anchor: 'job_1' }),
    );
  });

  it('is not found for a context the slot refuses, or a job the class refuses', async () => {
    const eachform = build(true);
    expect(await eachform.studioPreview(request({ pageContext: {} }))).toEqual({
      kind: 'not_found',
    });
    expect(await eachform.studioPreview(request({ pageContext: { jobId: 'job_2' } }))).toEqual({
      kind: 'not_found',
    });
  });

  it('is never read in a slot without access classes', async () => {
    const eachform = build(false);
    expect(await eachform.studioPreview(request())).toEqual({ kind: 'not_found' });
    expect(access).not.toHaveBeenCalled();
  });
});

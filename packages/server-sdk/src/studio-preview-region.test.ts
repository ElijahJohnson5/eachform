// A draft's region layout previews in place with live data (ADR-0031, ADR-0030): read as the
// admin through the region's access classes, its blocks re-checked, never a write.
import type { CollectionDefinition, FeatureStorage, UiTree } from '@eachform/protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import { createEachformServer, featureStorage } from './server.ts';
import type { EachformServer } from './server.ts';
import { memoryStore } from './storage/memory.ts';
import type { StudioPreviewPage, StudioPreviewRequest } from './studio-preview.ts';

const FEATURE = 'job-workbench';
const REGION = 'job.details.main';
const ADMIN: TrustedContext = { tenantId: 'tenant-a', actor: { id: 'u_admin', roles: ['admin'] } };
const JobRef = z.strictObject({ jobId: z.string().max(64) });

const EQUIPMENT: CollectionDefinition = {
  version: 1,
  record: {
    type: 'object',
    additionalProperties: false,
    required: ['serial', 'jobId'],
    properties: { serial: { type: 'string', maxLength: 64 }, jobId: { type: 'string' } },
  },
  indexes: ['jobId'],
  maxRecordBytes: 2048,
  maxRecordsPerTenant: 1000,
  access: { class: 'job-anchored', anchor: 'jobId' },
};
const INSTALLED: FeatureStorage = { protocol: 1, collections: { equipment: EQUIPMENT } };

const LAYOUT: UiTree = {
  protocol: 1,
  data: {
    equipment: { query: { collection: 'equipment', where: { jobId: { bind: 'slot.jobId' } } } },
  },
  root: {
    type: 'stack',
    children: [
      {
        type: 'columns',
        children: [
          { type: 'hostBlock', block: 'jobChecklist' },
          {
            type: 'list',
            items: { bind: 'data.equipment.items' },
            item: { type: 'text', value: { bind: 'item.body.serial' } },
          },
        ],
      },
    ],
  },
};

const DRAFT: StudioPreviewPage = {
  feature: FEATURE,
  id: 'job-details-main',
  slug: '',
  title: '',
  surface: REGION,
  audience: null,
  tree: LAYOUT,
  region: true,
};

let eachform: EachformServer;

function request(page: StudioPreviewPage = DRAFT): StudioPreviewRequest {
  return {
    request: new Request('http://app.test/api/eachform/studio/authoring'),
    author: ADMIN,
    page,
    pageContext: { jobId: 'job_1' },
    installed: INSTALLED,
    signal: new AbortController().signal,
  };
}

beforeEach(async () => {
  eachform = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    resolveContext: () => ADMIN,
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    slotRoute: { allowedOrigins: ['http://app.test'] },
    storage: memoryStore(),
  });
  for (const block of ['jobSummary', 'jobChecklist']) {
    eachform.block(block, { version: '1.0.0', description: block, label: block, props: JobRef });
  }
  eachform.region(REGION, {
    version: '1.0.0',
    description: 'Main column of the job page.',
    label: 'The job page',
    context: JobRef,
    blocks: ['jobSummary', 'jobChecklist'],
    permissions: ['jobs.read'],
    accessClasses: {
      'job-anchored': {
        description: 'Records about a job follow the job.',
        anchor: { entity: 'job', context: 'jobId' },
        operations: ['list', 'read'],
        authorize: ({ anchor }) => anchor === null || anchor === 'job_1',
      },
    },
  });
  const store = featureStorage(eachform)?.featureStore(ADMIN, {
    id: FEATURE,
    storage: INSTALLED,
    grantedCollections: ['equipment'],
  });
  await store?.collection('equipment').create('eq_1', { serial: 'SN-1', jobId: 'job_1' });
});

describe('a region draft preview', () => {
  it('reads the layout as the admin through the region access classes', async () => {
    expect(await eachform.studioPreview(request())).toMatchObject({
      kind: 'region',
      region: {
        name: REGION,
        panel: { data: { equipment: { items: [{ id: 'eq_1', body: { serial: 'SN-1' } }] } } },
      },
    });
  });

  it('refuses a layout that places a block the region does not offer', async () => {
    const tree = structuredClone(LAYOUT);
    tree.root = { type: 'stack', children: [{ type: 'hostBlock', block: 'customerNotes' }] };
    expect(await eachform.studioPreview(request({ ...DRAFT, tree }))).toEqual({
      kind: 'refused',
      code: 'invalid_tree',
    });
  });

  it('is not found for a region the host never registered', async () => {
    expect(await eachform.studioPreview(request({ ...DRAFT, surface: 'job.other' }))).toEqual({
      kind: 'not_found',
    });
  });
});

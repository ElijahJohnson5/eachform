/**
 * Test support for region plans (ADR-0031): a generic host with one replaceable region,
 * `job.details.main` (blocks `jobSummary`, `jobChecklist`, `jobPhotos`, context `{ jobId }`, a
 * read-only job-anchored access class), and a plan that rearranges it with one collection list
 * beside the checklist. Names are generic: nothing here is a product feature.
 */

import { digestJson } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';
import { createEachformServer, jsonSchema } from '@eachform/server';

import { TEST_STORAGE } from './test-plans.ts';
import type { StorageHost } from './test-plans.ts';

export const REGION = 'job.details.main';
export const BLOCKS = ['jobSummary', 'jobChecklist', 'jobPhotos'] as const;

const JOB_REF = jsonSchema({
  type: 'object',
  additionalProperties: false,
  required: ['jobId'],
  properties: { jobId: { type: 'string', minLength: 1, maxLength: 128 } },
});

/** The region test host; `edit` changes the catalog before its digest is taken. */
export function regionHost(
  edit: (catalog: CapabilityCatalog) => void = () => undefined,
): StorageHost {
  const server = createEachformServer({
    appId: 'fieldservice',
    environment: 'development',
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  });
  const labels = { jobSummary: 'Summary', jobChecklist: 'Checklist', jobPhotos: 'Photos' };
  for (const block of BLOCKS) {
    server.block(block, {
      version: '1.0.0',
      description: `The job's ${labels[block].toLowerCase()}.`,
      label: labels[block],
      props: JOB_REF,
    });
  }
  server.region(REGION, {
    version: '1.0.0',
    description: 'Main column of the job page.',
    label: 'The job page',
    context: JOB_REF,
    blocks: [...BLOCKS],
    permissions: ['jobs.read'],
    accessClasses: {
      'job-readonly': {
        description: 'Records about this job.',
        anchor: { entity: 'job', context: 'jobId' },
        operations: ['list', 'read'],
        authorize: () => true,
      },
    },
    catalog: {
      authorable: true,
      relationships: [{ type: 'names', field: '/jobId', entity: 'job' }],
    },
  });
  const contract = server.exportContract();
  const catalog: CapabilityCatalog = structuredClone(server.exportCatalog().catalog);
  catalog.catalogVersion = 2;
  const surfaces = catalog.storage?.surfaces ?? {};
  catalog.storage = { ...structuredClone(TEST_STORAGE), surfaces };
  edit(catalog);
  return {
    contract: contract.bundle,
    contractDigest: contract.digest,
    catalog,
    catalogDigest: digestJson(catalog),
  };
}

/** Checklist first with the equipment list beside it, photos below, the summary hidden. */
export function regionPlan(host: StorageHost): FeaturePlan {
  return {
    planVersion: 1,
    feature: { id: 'job-workbench', version: '1.0.0' },
    pins: { catalog: host.catalogDigest, contract: host.contractDigest },
    permissions: ['jobs.read'],
    collections: {
      equipment: {
        description: 'Equipment on a job.',
        access: 'job-readonly',
        anchor: { field: 'jobId', entity: 'job' },
        record: {
          type: 'object',
          additionalProperties: false,
          required: ['jobId', 'name'],
          properties: {
            jobId: { type: 'string', minLength: 1, maxLength: 128 },
            name: { type: 'string', minLength: 1, maxLength: 120 },
          },
        },
        indexes: ['jobId'],
        maxRecordBytes: 4096,
        maxRecordsPerTenant: 10_000,
      },
    },
    pages: {},
    regions: {
      [REGION]: {
        layout: [
          { cells: [{ block: 'jobChecklist' }, { view: 'equipment' }] },
          { cells: [{ block: 'jobPhotos' }] },
        ],
        views: [
          {
            id: 'equipment',
            title: 'Equipment',
            kind: 'list',
            collection: 'equipment',
            where: { jobId: { context: 'jobId' } },
            fields: [{ label: 'Name', value: { field: 'name' } }],
          },
        ],
      },
    },
  };
}

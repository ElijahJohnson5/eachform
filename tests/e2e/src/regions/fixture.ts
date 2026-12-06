// Two tenant-authored layouts of the job page's main column (ADR-0031), as Studio's
// `replaceRegion` writes them into a feature plan, checked and lowered by `@eachform/authoring`
// into ordinary signed-artifact bundles: the layout is the bundle's region tree, and the host has
// no code for either. job-workbench puts the inspection checklist first with the feature's own
// equipment list beside it, photos below and no details card; photo-review (a second layout of
// the same region, for the one-occupant rule) puts the photos first.
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkPlan, lowerPlan } from '@eachform/authoring/plan';
import { digestJson } from '@eachform/protocol';
import type {
  CapabilityCatalog,
  ContractBundle,
  FeaturePlan,
  PlanCollection,
} from '@eachform/protocol';

const CONTRACTS = fileURLToPath(
  new URL('../../../../apps/reference-field-service/eachform/contracts/', import.meta.url),
);
export const REGION = 'job.details.main';

function readJson(name: string): unknown {
  return JSON.parse(readFileSync(join(CONTRACTS, name), 'utf8'));
}

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the committed, checked catalog
const catalog = readJson('fieldservice.catalog.json') as CapabilityCatalog;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the committed, checked contract
const contract = readJson('fieldservice.contract.json') as ContractBundle;
const pins = { catalog: digestJson(catalog), contract: digestJson(contract) };

/** What the crew took to a job, one record per item, visible to whoever can see the job. */
const EQUIPMENT: PlanCollection = {
  description: 'Equipment the crew took to a job.',
  access: 'job-anchored',
  anchor: { field: 'jobId', entity: 'job' },
  record: {
    type: 'object',
    additionalProperties: false,
    required: ['jobId', 'name', 'condition'],
    properties: {
      jobId: { type: 'string', minLength: 1, maxLength: 128 },
      name: { type: 'string', minLength: 1, maxLength: 120 },
      condition: { type: 'string', enum: ['ready', 'needs_attention'] },
    },
  },
  indexes: ['jobId'],
  maxRecordBytes: 4096,
  maxRecordsPerTenant: 100_000,
};

export const FIXTURES: readonly FeaturePlan[] = [
  {
    planVersion: 1,
    feature: {
      id: 'job-workbench',
      version: '1.0.0',
      description: 'The job page with the checklist first and the equipment on site beside it.',
    },
    pins,
    permissions: ['jobs.read'],
    collections: { equipment: EQUIPMENT },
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
            title: 'Equipment on site',
            kind: 'list',
            collection: 'equipment',
            where: { jobId: { context: 'jobId' } },
            fields: [
              { label: 'Item', value: { field: 'name' } },
              {
                label: 'Condition',
                value: { field: 'condition' },
                options: { ready: 'Ready', needs_attention: 'Needs attention' },
              },
            ],
          },
        ],
      },
    },
  },
  {
    planVersion: 1,
    feature: {
      id: 'photo-review',
      version: '1.0.0',
      description: 'The job page with the photos first.',
    },
    pins,
    permissions: ['jobs.read'],
    pages: {},
    regions: {
      [REGION]: {
        layout: [{ cells: [{ block: 'jobPhotos' }] }, { cells: [{ block: 'jobSummary' }] }],
      },
    },
  },
];

/** Checks, lowers and writes each fixture's bundle under `<dir>/features/<id>/`. */
export async function writeFixtureBundles(dir: string): Promise<void> {
  for (const plan of FIXTURES) {
    const checked = checkPlan({ plan, catalog, contract });
    if (!checked.ok || checked.plan === undefined) {
      throw new Error(`${plan.feature.id}: ${JSON.stringify(checked.diagnostics)}`);
    }
    const bundle = lowerPlan(checked.plan, catalog);
    for (const file of bundle.files) {
      const path = join(dir, 'features', plan.feature.id, file.path);
      // oxlint-disable-next-line no-await-in-loop -- a few small files
      await mkdir(dirname(path), { recursive: true });
      // oxlint-disable-next-line no-await-in-loop -- a few small files
      await writeFile(path, file.text, 'utf8');
    }
  }
}

// The E6-x region experiment's trusted fixture features (docs/phase4/e6x-region-experiment.md),
// written as ordinary UI-only bundles the runtime verifies like any other: a manifest whose
// files are pinned by digest, a UI tree for the job.details.main region and, for job-workbench,
// a storage document. The reference app holds the replacement layout of each (trusted, keyed by
// feature id: src/server/eachform-regions.ts); the runtime decides which tenant has them.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { checkTreeStorage, digestJson, validateValue } from '@eachform/protocol';
import type { FeatureManifest, FeatureStorage } from '@eachform/protocol';

const REGION = 'job.details.main';

const KIT_STORAGE: FeatureStorage = {
  protocol: 1,
  collections: {
    kit: {
      version: 1,
      description: 'The equipment the crew took to a job, one record per job (record id = job id).',
      record: {
        type: 'object',
        additionalProperties: false,
        required: ['items', 'condition'],
        properties: {
          items: { type: 'string', minLength: 1, maxLength: 500 },
          condition: { type: 'string', enum: ['ready', 'needs_attention'] },
        },
      },
      indexes: [],
      maxRecordBytes: 4096,
      maxRecordsPerTenant: 100_000,
    },
  },
};

/** "My equipment list": what the crew took, saved with the job through the region's records. */
const EQUIPMENT_TREE = {
  protocol: 1,
  data: {
    job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } },
    kit: { record: { collection: 'kit', id: { bind: 'slot.jobId' } } },
  },
  root: {
    type: 'stack',
    gap: 'md',
    children: [
      { type: 'text', value: 'Equipment on site', tone: 'strong' },
      {
        type: 'when',
        test: { eq: [{ bind: 'data.job.kind' }, 'commercial'] },
        // oxlint-disable-next-line unicorn/no-thenable -- a UI tree `when` node, not a thenable
        then: {
          type: 'text',
          tone: 'muted',
          value: 'Commercial job: list every serialised item the crew brought.',
        },
        else: { type: 'text', tone: 'muted', value: 'List what the crew brought to this job.' },
      },
      {
        type: 'form',
        id: 'kit',
        submitLabel: 'Save equipment',
        submit: { saveRecord: { collection: 'kit', id: { bind: 'slot.jobId' } } },
        children: [
          {
            type: 'textArea',
            name: 'items',
            label: 'Equipment, one item per line',
            maxLength: 500,
            value: { bind: 'data.kit.body.items' },
          },
          {
            type: 'select',
            name: 'condition',
            label: 'Condition',
            options: [
              { value: 'ready', label: 'Ready' },
              { value: 'needs_attention', label: 'Needs attention' },
            ],
            value: { bind: 'data.kit.body.condition' },
          },
        ],
      },
    ],
  },
};

const PHOTOS_TREE = {
  protocol: 1,
  data: {},
  root: { type: 'text', value: 'Photo review', tone: 'strong' },
};

interface Fixture {
  readonly id: string;
  readonly description: string;
  readonly panel: string;
  readonly tree: unknown;
  readonly components: readonly string[];
  readonly storage?: FeatureStorage;
}

export const FIXTURES: readonly Fixture[] = [
  {
    id: 'job-workbench',
    description:
      'Reshapes the job page: the inspection card first, the equipment on site beside it, photos below, no details card.',
    panel: 'equipment',
    tree: EQUIPMENT_TREE,
    components: ['jobChecklist', 'jobPhotos'],
    storage: KIT_STORAGE,
  },
  {
    id: 'photo-review',
    description: 'Puts the photos first on the job page (a second replacement for one region).',
    panel: 'photos',
    tree: PHOTOS_TREE,
    components: ['jobPhotos', 'jobSummary'],
  },
];

/** Writes each fixture bundle under `<dir>/features/<id>/`. */
export async function writeFixtureBundles(dir: string): Promise<void> {
  for (const fixture of FIXTURES) {
    const out = join(dir, 'features', fixture.id);
    // oxlint-disable-next-line no-await-in-loop -- two small bundles
    await mkdir(join(out, 'ui'), { recursive: true });
    validateValue('ui-tree', fixture.tree);
    const issues = checkTreeStorage(
      fixture.tree,
      fixture.storage ?? { protocol: 1, collections: {} },
    );
    if (issues.length > 0) throw new Error(`${fixture.id}: ${JSON.stringify(issues)}`);
    const uiPath = `ui/${fixture.panel}.json`;
    // oxlint-disable-next-line no-await-in-loop -- two small bundles
    await writeFile(join(out, uiPath), JSON.stringify(fixture.tree));
    let storage: FeatureManifest['storage'];
    if (fixture.storage !== undefined) {
      // oxlint-disable-next-line no-await-in-loop -- two small bundles
      await writeFile(join(out, 'storage.json'), JSON.stringify(fixture.storage));
      storage = { path: 'storage.json', digest: digestJson(fixture.storage) };
    }
    const manifest: FeatureManifest = {
      protocol: 1,
      id: fixture.id,
      version: '1.0.0',
      description: fixture.description,
      requires: {
        slots: { [REGION]: '^1.0.0' },
        resources: fixture.storage === undefined ? {} : { 'jobs.get': '^1.0.0' },
        actions: {},
        hooks: {},
        // The host blocks its layout places: the runtime checks them against the contract.
        components: Object.fromEntries(fixture.components.map((name) => [name, '^1.0.0'])),
      },
      permissions: ['jobs.read'],
      ui: { [REGION]: { path: uiPath, digest: digestJson(fixture.tree) } },
      logic: {},
      ...(storage === undefined ? {} : { storage }),
    };
    validateValue('feature-manifest', manifest);
    // oxlint-disable-next-line no-await-in-loop -- two small bundles
    await writeFile(join(out, 'manifest.json'), JSON.stringify(manifest));
  }
}

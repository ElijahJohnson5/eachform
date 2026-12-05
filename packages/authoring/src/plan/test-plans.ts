/**
 * Test support for the plan checker and lowering: a generic host whose catalog is version 2
 * (with `storage`), and a synthetic plan with two feature-owned collections. Names are generic
 * on purpose (`feature-b`, `notes`, `marks`): nothing here is a product feature.
 */

import { digestJson } from '@eachform/protocol';
import type {
  CapabilityCatalog,
  ContractBundle,
  FeaturePlan,
  PlanView,
  ResourceView,
  StorageSupport,
} from '@eachform/protocol';
import { createEachformServer, jsonSchema } from '@eachform/server';

/** A page's single `view`, as a resource view (slice 3 tests edit these in place). */
export function resourceView(page: NonNullable<FeaturePlan['pages'][string]>): ResourceView {
  const view: PlanView | undefined = page.view;
  if (view === undefined || !Object.hasOwn(view, 'source')) {
    throw new Error('the page has no single resource view');
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed by `source` above
  return view as ResourceView;
}

const ID = { type: 'string', minLength: 1, maxLength: 128 } as const;

/** The catalog's `storage` section of the v2 test host. */
export const TEST_STORAGE: StorageSupport = {
  viewKinds: ['create', 'detail', 'edit', 'list', 'summary'],
  fieldTypes: ['boolean', 'enum', 'integer', 'number', 'string'],
  limits: {
    collections: 16,
    fieldsPerCollection: 64,
    indexes: 4,
    maxRecordBytes: 65_536,
    maxRecordsPerTenant: 1_000_000,
    listLimit: 50,
    whereFields: 2,
    viewsPerPage: 4,
    formsPerPage: 4,
    textLength: 500,
    summaryTiles: 6,
    summaryGroups: 2,
  },
  surfaces: {
    'custom.page': {
      recordContext: 'recordId',
      accessClasses: {
        'job-anchored': {
          description: 'Records about one job the actor may see; written while it is open.',
          anchor: { entity: 'job', context: 'jobId' },
          operations: ['create', 'list', 'read', 'update'],
          roles: { create: ['technician', 'supervisor'], update: ['technician', 'supervisor'] },
        },
        'job-readonly': {
          description: 'Records about one job, read only.',
          anchor: { entity: 'job', context: 'jobId' },
          operations: ['list', 'read'],
        },
        'team-anchored': {
          description: 'Records about one team.',
          anchor: { entity: 'team' },
          operations: ['create', 'list', 'read', 'update'],
        },
      },
    },
  },
};

/** A test host like the reference app, with its catalog raised to version 2. */
export interface StorageHost {
  readonly contract: ContractBundle;
  readonly contractDigest: string;
  readonly catalog: CapabilityCatalog;
  readonly catalogDigest: string;
}

/**
 * The v2 test host: `custom.page` (route context `jobId`, `recordId`, navigation, three access
 * classes), `other.page` (authorable, no storage), `jobs.list` and `jobs.get`. `edit` changes the
 * catalog before its digest is taken.
 */
export function storageHost(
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
  server.resource('jobs.list', {
    version: '1.0.0',
    description: 'Jobs.',
    input: jsonSchema({ type: 'object', additionalProperties: false, properties: {} }),
    output: jsonSchema({
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'title'],
            properties: { id: ID, title: { type: 'string' }, count: { type: 'integer' } },
          },
        },
      },
    }),
    permissions: ['jobs.read'],
    catalog: {
      authorable: true,
      relationships: [{ type: 'names', field: '/items/id', entity: 'job' }],
    },
    authorize: () => true,
    resolve: () => ({ items: [] }),
  });
  server.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'Pages.',
    context: jsonSchema({
      type: 'object',
      additionalProperties: false,
      properties: { jobId: ID, recordId: ID },
    }),
    permissions: ['jobs.read'],
    resources: ['jobs.list'],
    navigation: { placement: 'main', description: 'Main navigation' },
    authorize: () => true,
    catalog: {
      authorable: true,
      relationships: [{ type: 'names', field: '/jobId', entity: 'job' }],
    },
  });
  server.pageSurface('other.page', {
    version: '1.0.0',
    description: 'Pages without storage support.',
    context: jsonSchema({
      type: 'object',
      additionalProperties: false,
      properties: { jobId: ID },
    }),
    permissions: ['jobs.read'],
    authorize: () => true,
    catalog: { authorable: true },
  });
  const contract = server.exportContract();
  const catalog: CapabilityCatalog = structuredClone(server.exportCatalog().catalog);
  catalog.catalogVersion = 2;
  catalog.storage = structuredClone(TEST_STORAGE);
  catalog.renderer.pageNodes = [
    ...new Set([...catalog.renderer.pageNodes, 'link', 'form', 'checkbox', 'input', 'select']),
  ];
  edit(catalog);
  return {
    contract: contract.bundle,
    contractDigest: contract.digest,
    catalog,
    catalogDigest: digestJson(catalog),
  };
}

/** A synthetic feature with two job-anchored collections and list, create, detail, edit views. */
export function storagePlan(host: StorageHost): FeaturePlan {
  return {
    planVersion: 1,
    feature: { id: 'feature-b', version: '1.0.0' },
    pins: { catalog: host.catalogDigest, contract: host.contractDigest },
    permissions: ['jobs.read'],
    collections: {
      notes: {
        description: 'Notes about a job.',
        access: 'job-anchored',
        anchor: { field: 'jobId', entity: 'job' },
        record: {
          type: 'object',
          additionalProperties: false,
          required: ['jobId', 'title', 'state'],
          properties: {
            jobId: { type: 'string', minLength: 1, maxLength: 128 },
            title: { type: 'string', minLength: 1, maxLength: 120 },
            body: { type: 'string', maxLength: 2000 },
            priority: { type: 'integer', minimum: 1, maximum: 5 },
            done: { type: 'boolean' },
            state: { type: 'string', enum: ['open', 'closed'] },
            tags: { type: 'array', items: { type: 'string' } },
          },
        },
        indexes: ['jobId', 'state'],
        maxRecordBytes: 4096,
        maxRecordsPerTenant: 10_000,
      },
      marks: {
        access: 'job-anchored',
        anchor: { field: 'jobId', entity: 'job' },
        record: {
          type: 'object',
          additionalProperties: false,
          required: ['jobId', 'label'],
          properties: {
            jobId: { type: 'string', minLength: 1, maxLength: 128 },
            label: { type: 'string', minLength: 1, maxLength: 64 },
          },
        },
        indexes: ['jobId'],
        maxRecordBytes: 1024,
        maxRecordsPerTenant: 1000,
      },
    },
    pages: {
      'job-notes': {
        surface: 'custom.page',
        slug: 'job-notes',
        title: 'Job notes',
        views: [
          {
            id: 'items',
            kind: 'list',
            title: 'Notes',
            collection: 'notes',
            where: { jobId: { context: 'jobId' } },
            fields: [
              { label: 'Title', value: { field: 'title' } },
              { label: 'State', value: { field: 'state' }, display: 'badge' },
            ],
            links: [{ label: 'Edit', page: 'note-edit', context: { recordId: { record: 'id' } } }],
          },
          {
            id: 'add',
            kind: 'create',
            title: 'Add a note',
            collection: 'notes',
            anchor: { context: 'jobId' },
            fields: [
              { field: 'title', label: 'Title' },
              { field: 'body', label: 'Body' },
              { field: 'priority', label: 'Priority' },
              { field: 'done', label: 'Done' },
              { field: 'state', label: 'State', options: { open: 'Open', closed: 'Closed' } },
            ],
            submitLabel: 'Add note',
          },
        ],
      },
      'note-edit': {
        surface: 'custom.page',
        slug: 'note-edit',
        title: 'Edit note',
        views: [
          {
            id: 'shown',
            kind: 'detail',
            collection: 'notes',
            record: { context: 'recordId' },
            fields: [
              { label: 'Job', value: { field: 'jobId' } },
              { label: 'Updated', value: { record: 'updatedAt' } },
            ],
            links: [{ label: 'Back', page: 'job-notes', context: { jobId: { field: 'jobId' } } }],
          },
          {
            id: 'change',
            kind: 'edit',
            collection: 'notes',
            record: { context: 'recordId' },
            fields: [
              { field: 'title', label: 'Title' },
              { field: 'state', label: 'State' },
            ],
            submitLabel: 'Save',
          },
        ],
      },
      'open-notes': {
        surface: 'custom.page',
        slug: 'open-notes',
        title: 'Open notes',
        navigation: { label: 'Open notes', order: 30 },
        view: {
          kind: 'list',
          collection: 'notes',
          where: { state: { const: 'open' } },
          limit: 20,
          fields: [
            { label: 'Title', value: { field: 'title' } },
            { label: 'Priority', value: { field: 'priority' } },
          ],
          links: [{ label: 'Open', page: 'note-edit', context: { recordId: { record: 'id' } } }],
        },
      },
      'job-marks': {
        surface: 'custom.page',
        slug: 'job-marks',
        title: 'Job marks',
        views: [
          {
            id: 'items',
            kind: 'list',
            collection: 'marks',
            where: { jobId: { context: 'jobId' } },
            fields: [{ label: 'Label', value: { field: 'label' } }],
          },
          {
            id: 'add',
            kind: 'create',
            collection: 'marks',
            anchor: { context: 'jobId' },
            fields: [{ field: 'label', label: 'Label' }],
          },
        ],
      },
    },
  };
}

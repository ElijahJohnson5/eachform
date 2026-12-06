/**
 * Test support for the plan checker tests (`check*.test.ts`): a host like the reference app with
 * resource views (`check`), and the version 2 storage host of `test-plans.ts` (`checkStorage`).
 */

import type {
  CapabilityCatalog,
  CollectionView,
  ContractBundle,
  FeaturePlan,
} from '@eachform/protocol';
import { createEachformServer, jsonSchema } from '@eachform/server';

import { checkPlan } from './check.ts';
import type { PlanCheck } from './check.ts';
import { storageHost, storagePlan } from './test-plans.ts';
import type { StorageHost } from './test-plans.ts';

const ID = { type: 'string', minLength: 1, maxLength: 128 } as const;

/** A host like the reference app: one page surface, two resources, an unauthorable one. */
function host() {
  const server = createEachformServer({
    appId: 'fieldservice',
    environment: 'development',
    permissions: {
      'jobs.read': { description: 'Read jobs' },
      'reports.read': { description: 'Read reports' },
    },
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
    input: jsonSchema({
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { enum: ['scheduled', 'completed'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
    }),
    output: jsonSchema({
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      properties: {
        total: { type: 'integer' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'title'],
            properties: {
              id: ID,
              title: { type: 'string' },
              valueCents: { type: 'integer' },
              tags: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    }),
    permissions: ['jobs.read'],
    catalog: { authorable: true },
    authorize: () => true,
    resolve: () => ({ items: [] }),
  });
  server.resource('jobs.get', {
    version: '1.0.0',
    description: 'One job.',
    input: jsonSchema({
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: { jobId: ID },
    }),
    output: jsonSchema({
      type: 'object',
      additionalProperties: false,
      required: ['status'],
      properties: { status: { type: 'string' }, valueCents: { type: 'integer' } },
    }),
    permissions: ['jobs.read'],
    catalog: { authorable: true },
    authorize: () => true,
    resolve: () => ({ status: 'x' }),
  });
  server.resource('reports.revenue', {
    version: '1.0.0',
    description: 'Revenue report.',
    input: jsonSchema({ type: 'object', additionalProperties: false, properties: {} }),
    output: jsonSchema({ type: 'object', properties: { total: { type: 'integer' } } }),
    permissions: ['reports.read'],
    authorize: () => true,
    resolve: () => ({ total: 0 }),
  });
  server.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'Pages.',
    context: jsonSchema({
      type: 'object',
      additionalProperties: false,
      properties: { jobId: ID, count: { type: 'integer' } },
    }),
    permissions: ['jobs.read'],
    resources: ['jobs.list', 'jobs.get'],
    navigation: { placement: 'main', description: 'Main navigation' },
    authorize: () => true,
    catalog: { authorable: true },
  });
  server.pageSurface('bare.page', {
    version: '1.0.0',
    description: 'A surface without navigation, not offered to authoring.',
    context: jsonSchema({ type: 'object', additionalProperties: false, properties: {} }),
    authorize: () => true,
  });
  const contract = server.exportContract();
  const catalog = server.exportCatalog();
  return {
    contract: contract.bundle,
    catalog: catalog.catalog,
    catalogDigest: catalog.digest,
    contractDigest: contract.digest,
  };
}

/** The resource host: its contract and catalog with their digests. */
export const HOST: StorageHost = host();

function basePlan(): FeaturePlan {
  return {
    planVersion: 1,
    feature: { id: 'scheduled-jobs', version: '1.0.0' },
    pins: { catalog: HOST.catalogDigest, contract: HOST.contractDigest },
    permissions: ['jobs.read'],
    pages: {
      list: {
        surface: 'custom.page',
        slug: 'scheduled-jobs',
        title: 'Scheduled jobs',
        navigation: { label: 'Scheduled jobs', order: 10 },
        view: {
          kind: 'list',
          source: { resource: 'jobs.list', input: { status: { const: 'scheduled' } } },
          items: 'items',
          fields: [
            { label: 'Job', value: { field: 'title' } },
            { label: 'Value', value: { field: 'valueCents' } },
          ],
        },
      },
      summary: {
        surface: 'custom.page',
        slug: 'job-summary',
        title: 'Job summary',
        view: {
          kind: 'detail',
          source: { resource: 'jobs.get', input: { jobId: { context: 'jobId' } } },
          fields: [{ label: 'Status', value: { field: 'status' } }],
        },
      },
    },
  };
}

export function check(
  edit: (plan: FeaturePlan) => void = () => undefined,
  inputs: {
    catalog?: CapabilityCatalog;
    contract?: ContractBundle;
  } = {},
): PlanCheck {
  const plan = basePlan();
  edit(plan);
  return checkPlan({
    plan,
    catalog: inputs.catalog ?? HOST.catalog,
    contract: inputs.contract ?? HOST.contract,
  });
}

export const codes = (result: PlanCheck): string[] =>
  result.diagnostics.map((d) => `${d.code} ${d.pointer}`);

export const STORAGE_HOST: StorageHost = storageHost();

export type Plan = ReturnType<typeof storagePlan>;
export type Page = NonNullable<Plan['pages'][string]>;
export type Collection = NonNullable<NonNullable<Plan['collections']>[string]>;

export function pageOf(plan: Plan, id: string): Page {
  const page = plan.pages[id];
  if (!page) throw new Error(`no page ${id}`);
  return page;
}

export function viewOf(plan: Plan, id: string, index: number): CollectionView {
  const view = pageOf(plan, id).views?.[index] ?? pageOf(plan, id).view;
  if (!view || !('collection' in view) || view.kind === 'summary' || view.kind === 'board') {
    throw new Error(`no collection view ${id}/${index}`);
  }
  return view;
}

export function notes(plan: Plan): Collection {
  const collection = plan.collections?.['notes'];
  if (!collection) throw new Error('no notes');
  return collection;
}

export function checkStorage(
  edit: (plan: Plan) => void = () => undefined,
  against: StorageHost = STORAGE_HOST,
): PlanCheck {
  const plan = storagePlan(against);
  edit(plan);
  return checkPlan({ plan, catalog: against.catalog, contract: against.contract });
}

import type { CapabilityCatalog, ContractBundle, FeaturePlan } from '@eachform/protocol';
import { createEachformServer, jsonSchema } from '@eachform/server';
import { describe, expect, it } from 'vitest';

import { checkPlan } from './check.ts';
import type { PlanCheck } from './check.ts';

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

const HOST = host();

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

function check(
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

const codes = (result: PlanCheck) => result.diagnostics.map((d) => `${d.code} ${d.pointer}`);

describe('checkPlan', () => {
  it('accepts a plan over authorable capabilities, warning about optional context', () => {
    const result = check();
    expect(result.ok).toBe(true);
    expect(codes(result)).toEqual([
      'plan.binding.optional_context /pages/summary/view/source/input/jobId',
    ]);
    expect(result.catalogDigest).toBe(HOST.catalogDigest);
  });

  it('refuses stale pins with the current digest as the alternative', () => {
    const stale = `sha256:${'0'.repeat(64)}`;
    const result = check((plan) => {
      plan.pins = { catalog: stale, contract: stale };
    });
    expect(result.ok).toBe(false);
    expect(codes(result)).toContain('plan.pin.stale_catalog /pins/catalog');
    expect(codes(result)).toContain('plan.pin.stale_contract /pins/contract');
    const diagnostic = result.diagnostics.find((d) => d.code === 'plan.pin.stale_catalog');
    expect(diagnostic?.alternative).toContain(HOST.catalogDigest);
  });

  it('refuses a catalog exported from another contract', () => {
    const contract = {
      ...HOST.contract,
      permissions: { ...HOST.contract.permissions, 'x.y': { description: 'x' } },
    };
    const result = check(() => undefined, { contract });
    expect(codes(result)).toContain('plan.pin.catalog_contract_mismatch ');
  });

  it('explains an unavailable capability with the authorable alternatives', () => {
    const result = check((plan) => {
      const page = plan.pages['list'];
      if (page) page.view.source = { resource: 'reports.revenue', input: {} };
    });
    const diagnostic = result.diagnostics.find((d) => d.code === 'plan.capability.unavailable');
    expect(diagnostic).toMatchObject({
      pointer: '/pages/list/view/source/resource',
      severity: 'error',
    });
    expect(diagnostic?.message).toContain('not authorable');
    expect(diagnostic?.alternative).toBe(
      'Read one of the resources this surface offers: `jobs.list`, `jobs.get`.',
    );
    const missing = check((plan) => {
      const page = plan.pages['list'];
      if (page) page.surface = 'nope.page';
    });
    expect(codes(missing)).toContain('plan.capability.unavailable /pages/list/surface');
    expect(missing.diagnostics[0]?.alternative).toBe(
      'Use an authorable page surface: `custom.page`.',
    );
    // Reported once: a context binding is not checked again against a missing surface.
    const cascade = check((plan) => {
      const page = plan.pages['summary'];
      if (page) page.surface = 'nope.page';
    });
    expect(codes(cascade)).toEqual(['plan.capability.unavailable /pages/summary/surface']);
  });

  it('refuses navigation where the surface has none, and on pages that need context', () => {
    const bare = check((plan) => {
      const page = plan.pages['list'];
      if (page) page.surface = 'bare.page';
    });
    expect(codes(bare)).toContain('plan.navigation.unsupported /pages/list/navigation');
    const needsContext = check((plan) => {
      const page = plan.pages['summary'];
      if (page) page.navigation = { label: 'Summary', order: 1 };
    });
    expect(codes(needsContext)).toContain(
      'plan.navigation.requires_context /pages/summary/navigation',
    );
  });

  it('refuses unsupported context, unknown fields, wrong types and the wrong direction', () => {
    const result = check((plan) => {
      const list = plan.pages['list'];
      const summary = plan.pages['summary'];
      if (!list || !summary) return;
      list.view.source.input = {
        status: { const: 'cancelled' },
        limit: { const: 'ten' },
        owner: { const: 'me' },
        sort: { field: 'title' },
      };
      list.view.fields = [
        { label: 'Job', value: { field: 'name' } },
        { label: 'Tags', value: { field: 'tags' } },
        { label: 'Tenant', value: { context: 'tenantId' } },
      ];
      summary.view.source.input = { jobId: { context: 'count' } };
    });
    expect(codes(result)).toEqual(
      expect.arrayContaining([
        'plan.binding.type_mismatch /pages/list/view/source/input/status',
        'plan.binding.type_mismatch /pages/list/view/source/input/limit',
        'plan.binding.unknown_field /pages/list/view/source/input/owner',
        'plan.binding.unknown_field /pages/list/view/source/input/sort',
        'plan.binding.unknown_field /pages/list/view/fields/0/value/field',
        'plan.binding.type_mismatch /pages/list/view/fields/1/value',
        'plan.context.unsupported /pages/list/view/fields/2/value/context',
        'plan.binding.type_mismatch /pages/summary/view/source/input/jobId',
      ]),
    );
    const direction = check((plan) => {
      const list = plan.pages['list'];
      if (list) list.view.source.input = { status: { field: 'title' } };
    });
    expect(codes(direction)).toContain(
      'plan.binding.direction /pages/list/view/source/input/status',
    );
    const context = check((plan) => {
      const summary = plan.pages['summary'];
      if (summary) summary.view.source.input = { jobId: { context: 'customerId' } };
    });
    const unsupported = context.diagnostics.find((d) => d.code === 'plan.context.unsupported');
    expect(unsupported?.alternative).toBe(
      'Use one of its context fields: `count`, `jobId`, or a literal.',
    );
  });

  it('refuses a missing required input and list/detail shape errors', () => {
    const result = check((plan) => {
      const list = plan.pages['list'];
      const summary = plan.pages['summary'];
      if (!list || !summary) return;
      summary.view.source.input = {};
      delete list.view.items;
      summary.view.items = 'items';
    });
    expect(codes(result)).toEqual(
      expect.arrayContaining([
        'plan.binding.missing_required /pages/summary/view/source/input',
        'plan.view.items /pages/list/view',
        'plan.view.items /pages/summary/view/items',
      ]),
    );
    const notArray = check((plan) => {
      const list = plan.pages['list'];
      if (list) list.view.items = 'total';
    });
    expect(codes(notArray)).toContain('plan.binding.type_mismatch /pages/list/view/items');
  });

  it('checks permissions against what the plan uses and the contract declares', () => {
    const missing = check((plan) => {
      plan.permissions = [];
    });
    expect(codes(missing)).toContain('plan.permission.missing /pages/list/surface');
    const extra = check((plan) => {
      plan.permissions = ['jobs.read', 'reports.read', 'admin.everything'];
    });
    expect(codes(extra)).toEqual(
      expect.arrayContaining([
        'plan.permission.unused /permissions/1',
        'plan.permission.unknown /permissions/2',
      ]),
    );
    expect(extra.diagnostics.find((d) => d.code === 'plan.permission.unused')?.severity).toBe(
      'warning',
    );
  });

  it('refuses two pages with one slug and a schema-invalid plan', () => {
    const conflict = check((plan) => {
      const summary = plan.pages['summary'];
      if (summary) summary.slug = 'scheduled-jobs';
    });
    expect(codes(conflict)).toContain('plan.page.slug_conflict /pages/summary/slug');
    const invalid = check((plan) => {
      (plan as { planVersion: number }).planVersion = 2;
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.diagnostics[0]?.code).toBe('plan.schema');
    expect(invalid.plan).toBeUndefined();
  });

  it('gives every diagnostic a stable code, a pointer and an alternative', () => {
    const result = check((plan) => {
      plan.pins.catalog = `sha256:${'1'.repeat(64)}`;
      plan.permissions = ['admin.everything'];
      const list = plan.pages['list'];
      if (list) list.view.source = { resource: 'reports.revenue', input: { x: { const: 1 } } };
    });
    for (const diagnostic of result.diagnostics) {
      expect(diagnostic.code).toMatch(/^plan\.[a-z_.]+$/);
      expect(diagnostic.pointer).toMatch(/^(\/[^/]+)*$/);
      expect(diagnostic.alternative.length).toBeGreaterThan(10);
    }
  });

  it('does not depend on feature names', () => {
    const renamed = check((plan) => {
      plan.feature.id = 'anything-else';
    });
    expect(codes(renamed)).toEqual(codes(check()));
  });
});

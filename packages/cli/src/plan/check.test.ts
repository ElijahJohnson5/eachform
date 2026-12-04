import type {
  CapabilityCatalog,
  CollectionView,
  ContractBundle,
  FeaturePlan,
} from '@eachform/protocol';
import { createEachformServer, jsonSchema } from '@eachform/server';
import { describe, expect, it } from 'vitest';

import { checkPlan } from './check.ts';
import type { PlanCheck, PlanDiagnostic } from './check.ts';
import { resourceView, storageHost, storagePlan } from './test-plans.ts';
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
      if (page) resourceView(page).source = { resource: 'reports.revenue', input: {} };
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
      resourceView(list).source.input = {
        status: { const: 'cancelled' },
        limit: { const: 'ten' },
        owner: { const: 'me' },
        sort: { field: 'title' },
      };
      resourceView(list).fields = [
        { label: 'Job', value: { field: 'name' } },
        { label: 'Tags', value: { field: 'tags' } },
        { label: 'Tenant', value: { context: 'tenantId' } },
      ];
      resourceView(summary).source.input = { jobId: { context: 'count' } };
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
      if (list) resourceView(list).source.input = { status: { field: 'title' } };
    });
    expect(codes(direction)).toContain(
      'plan.binding.direction /pages/list/view/source/input/status',
    );
    const context = check((plan) => {
      const summary = plan.pages['summary'];
      if (summary) resourceView(summary).source.input = { jobId: { context: 'customerId' } };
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
      resourceView(summary).source.input = {};
      delete resourceView(list).items;
      resourceView(summary).items = 'items';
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
      if (list) resourceView(list).items = 'total';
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
      if (list)
        resourceView(list).source = { resource: 'reports.revenue', input: { x: { const: 1 } } };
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

// --- Collections and collection views (catalog version 2, ADR-0016) ----------------------------

const STORAGE_HOST = storageHost();

type Plan = ReturnType<typeof storagePlan>;
type Page = NonNullable<Plan['pages'][string]>;
type Collection = NonNullable<NonNullable<Plan['collections']>[string]>;

function pageOf(plan: Plan, id: string): Page {
  const page = plan.pages[id];
  if (!page) throw new Error(`no page ${id}`);
  return page;
}

function viewOf(plan: Plan, id: string, index: number): CollectionView {
  const view = pageOf(plan, id).views?.[index] ?? pageOf(plan, id).view;
  if (!view || !('collection' in view)) throw new Error(`no collection view ${id}/${index}`);
  return view;
}

function notes(plan: Plan): Collection {
  const collection = plan.collections?.['notes'];
  if (!collection) throw new Error('no notes');
  return collection;
}

function checkStorage(
  edit: (plan: Plan) => void = () => undefined,
  against: StorageHost = STORAGE_HOST,
): PlanCheck {
  const plan = storagePlan(against);
  edit(plan);
  return checkPlan({ plan, catalog: against.catalog, contract: against.contract });
}

/** The diagnostic with `code` at `pointer`, asserted to carry a usable alternative. */
function expectDiagnostic(result: PlanCheck, code: string, pointer: string): PlanDiagnostic {
  const found = result.diagnostics.find((d) => d.code === code && d.pointer === pointer);
  if (!found) throw new Error(`no ${code} at ${pointer}; got ${codes(result).join(', ')}`);
  expect(found.alternative.length).toBeGreaterThan(10);
  expect(found.message.length).toBeGreaterThan(10);
  return found;
}

describe('checkPlan with collections', () => {
  it('accepts a plan with two collections and list, create, detail and edit views', () => {
    const result = checkStorage();
    expect(codes(result)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('refuses unknown and other features’ collections, warns about unused ones', () => {
    const result = checkStorage((plan) => {
      viewOf(plan, 'job-marks', 0).collection = 'pins';
      viewOf(plan, 'job-marks', 1).collection = 'feature-a/marks';
    });
    expect(
      expectDiagnostic(result, 'plan.collection.unknown', '/pages/job-marks/views/0/collection')
        .alternative,
    ).toContain('`marks`, `notes`');
    const foreign = expectDiagnostic(
      result,
      'plan.collection.foreign',
      '/pages/job-marks/views/1/collection',
    );
    expect(foreign.message).toContain('another feature');
    const unused = expectDiagnostic(result, 'plan.collection.unused', '/collections/marks');
    expect(unused.severity).toBe('warning');
  });

  it('refuses a record schema outside the feature-storage subset', () => {
    const result = checkStorage((plan) => {
      notes(plan).indexes = ['jobId', 'tags'];
    });
    expectDiagnostic(result, 'plan.collection.schema', '/collections/notes');
    const pattern = checkStorage((plan) => {
      const title = notes(plan).record.properties['title'];
      if (title) Object.assign(title, { pattern: '^a' });
    });
    // A regular expression is not part of the record schema subset: the plan schema refuses it.
    expect(pattern.diagnostics[0]?.code).toBe('plan.schema');
  });

  it('checks the anchor: a required string field naming an entity the access class anchors to', () => {
    const field = checkStorage((plan) => {
      notes(plan).anchor.field = 'priority';
    });
    expectDiagnostic(field, 'plan.anchor.field', '/collections/notes/anchor/field');
    const unknown = checkStorage((plan) => {
      notes(plan).anchor.entity = 'vehicle';
    });
    expect(
      expectDiagnostic(unknown, 'plan.anchor.unknown_entity', '/collections/notes/anchor/entity')
        .alternative,
    ).toContain('`job`');
    const mismatch = checkStorage((plan) => {
      notes(plan).anchor.entity = 'team';
    });
    expectDiagnostic(mismatch, 'plan.anchor.mismatch', '/collections/notes/anchor/entity');
  });

  it('refuses an anchor that does not come from the surface context naming the entity', () => {
    const literal = checkStorage((plan) => {
      viewOf(plan, 'job-notes', 1).anchor = { const: 'job_1' };
    });
    expect(literal.ok).toBe(false);
    expectDiagnostic(literal, 'plan.anchor.not_on_surface', '/pages/job-notes/views/1/anchor');
    const otherField = checkStorage((plan) => {
      viewOf(plan, 'job-notes', 1).anchor = { context: 'recordId' };
      viewOf(plan, 'job-notes', 0).where = { jobId: { context: 'recordId' } };
    });
    expectDiagnostic(otherField, 'plan.anchor.not_on_surface', '/pages/job-notes/views/1/anchor');
    expectDiagnostic(
      otherField,
      'plan.anchor.not_on_surface',
      '/pages/job-notes/views/0/where/jobId',
    );
    const missing = checkStorage((plan) => {
      delete viewOf(plan, 'job-notes', 1).anchor;
    });
    expectDiagnostic(missing, 'plan.anchor.not_on_surface', '/pages/job-notes/views/1');
  });

  it('refuses an access class the surface does not offer, and operations it does not allow', () => {
    const otherSurface = checkStorage((plan) => {
      pageOf(plan, 'job-marks').surface = 'other.page';
    });
    expectDiagnostic(
      otherSurface,
      'plan.access.unavailable',
      '/pages/job-marks/views/0/collection',
    );
    const unknownClass = checkStorage((plan) => {
      notes(plan).access = 'org-wide';
    });
    expect(
      expectDiagnostic(unknownClass, 'plan.access.unavailable', '/collections/notes/access')
        .alternative,
    ).toContain('`job-anchored`');
    const readOnly = checkStorage((plan) => {
      notes(plan).access = 'job-readonly';
    });
    const create = expectDiagnostic(
      readOnly,
      'plan.access.operation',
      '/pages/job-notes/views/1/kind',
    );
    expect(create.alternative).toContain('`list`, `detail`');
    expectDiagnostic(readOnly, 'plan.access.operation', '/pages/note-edit/views/1/kind');
  });

  it('explains that collections need a version 2 catalog', () => {
    const v1 = storageHost((catalog) => {
      catalog.catalogVersion = 1;
      delete catalog.storage;
    });
    const result = checkStorage(() => undefined, v1);
    expect(
      expectDiagnostic(result, 'plan.access.unavailable', '/collections/notes/access').alternative,
    ).toContain('version 2');
  });

  it('refuses view fields the record schema does not have, or cannot edit', () => {
    const result = checkStorage((plan) => {
      const list = viewOf(plan, 'job-notes', 0);
      list.fields = [{ label: 'Owner', value: { field: 'owner' } }];
      viewOf(plan, 'job-notes', 1).fields = [
        { field: 'title', label: 'Title' },
        { field: 'state', label: 'State' },
        { field: 'tags', label: 'Tags' },
        { field: 'jobId', label: 'Job' },
        { field: 'colour', label: 'Colour' },
        { field: 'title', label: 'Again' },
      ];
    });
    expectDiagnostic(result, 'plan.field.unknown', '/pages/job-notes/views/0/fields/0/value/field');
    const tags = expectDiagnostic(
      result,
      'plan.field.not_editable',
      '/pages/job-notes/views/1/fields/2/field',
    );
    expect(tags.message).toContain('array');
    expect(tags.alternative).toContain('`title`');
    const anchor = expectDiagnostic(
      result,
      'plan.field.not_editable',
      '/pages/job-notes/views/1/fields/3/field',
    );
    expect(anchor.message).toContain('anchor');
    expectDiagnostic(result, 'plan.field.unknown', '/pages/job-notes/views/1/fields/4/field');
    expectDiagnostic(result, 'plan.field.duplicate', '/pages/job-notes/views/1/fields/5/field');
  });

  it('refuses displayed values in forms, form fields in lists and bad option labels', () => {
    const result = checkStorage((plan) => {
      viewOf(plan, 'job-notes', 0).fields = [{ field: 'title', label: 'Title' }];
      viewOf(plan, 'note-edit', 1).fields = [
        { label: 'Title', value: { field: 'title' } },
        { field: 'state', label: 'State', options: { archived: 'Archived' } },
        { field: 'priority', label: 'Priority', options: { one: 'One' } },
      ];
    });
    expect(result.ok).toBe(false);
    expectDiagnostic(result, 'plan.field.kind', '/pages/job-notes/views/0/fields/0');
    expectDiagnostic(result, 'plan.field.kind', '/pages/note-edit/views/1/fields/0');
    expectDiagnostic(result, 'plan.field.options', '/pages/note-edit/views/1/fields/1/options');
    expectDiagnostic(result, 'plan.field.options', '/pages/note-edit/views/1/fields/2/options');
  });

  it('refuses a create form that leaves required fields out', () => {
    const result = checkStorage((plan) => {
      viewOf(plan, 'job-notes', 1).fields = [{ field: 'body', label: 'Body' }];
    });
    const missing = expectDiagnostic(
      result,
      'plan.create.missing_required',
      '/pages/job-notes/views/1/fields',
    );
    expect(missing.message).toContain('`title`, `state`');
    expect(missing.message).not.toContain('jobId');
  });

  it('fixes record fields of a create view with set, counted toward the required fields', () => {
    const result = checkStorage((plan) => {
      const add = viewOf(plan, 'job-notes', 1);
      add.fields = [{ field: 'title', label: 'Title' }];
      add.set = { state: { const: 'open' }, priority: { const: 3 }, done: { const: false } };
    });
    expect(codes(result)).toEqual([]);
    expect(result.ok).toBe(true);
    // Without the fixed state, the form misses a required field.
    const missing = checkStorage((plan) => {
      const add = viewOf(plan, 'job-notes', 1);
      add.fields = [{ field: 'title', label: 'Title' }];
      add.set = { priority: { const: 3 } };
    });
    const diagnostic = expectDiagnostic(
      missing,
      'plan.create.missing_required',
      '/pages/job-notes/views/1/fields',
    );
    expect(diagnostic.message).toContain('`state`');
    expect(diagnostic.alternative).toContain('set');
  });

  it('refuses set values the record cannot hold, the anchor, form fields and unknown fields', () => {
    const result = checkStorage((plan) => {
      notes(plan).record.properties['body'] = { type: 'string', maxLength: 10 };
      const add = viewOf(plan, 'job-notes', 1);
      add.fields = [{ field: 'title', label: 'Title' }];
      add.set = {
        state: { const: 'archived' },
        priority: { const: 9 },
        done: { const: 'yes' },
        body: { const: 'x'.repeat(11) },
        jobId: { const: 'job_1' },
        title: { const: 'Fixed' },
        colour: { const: 'red' },
      };
    });
    expect(result.ok).toBe(false);
    const at = '/pages/job-notes/views/1/set';
    expect(expectDiagnostic(result, 'plan.set.value', `${at}/state/const`).alternative).toContain(
      'one of "open", "closed"',
    );
    expect(expectDiagnostic(result, 'plan.set.value', `${at}/priority/const`).message).toContain(
      'more than 5',
    );
    expect(expectDiagnostic(result, 'plan.set.value', `${at}/done/const`).message).toContain(
      'takes boolean, not string',
    );
    expect(expectDiagnostic(result, 'plan.set.value', `${at}/body/const`).message).toContain(
      'longer than 10 characters',
    );
    expectDiagnostic(result, 'plan.set.anchor', `${at}/jobId`);
    expectDiagnostic(result, 'plan.set.form_field', `${at}/title`);
    expect(
      expectDiagnostic(result, 'plan.set.unknown_field', `${at}/colour`).alternative,
    ).toContain('`body`');
    // Every fixed field counts as covered: no missing-required on top.
    expect(codes(result).filter((c) => c.startsWith('plan.create.missing_required'))).toEqual([]);
    // Arrays cannot be fixed by a literal; null is not a record value.
    const shapes = checkStorage((plan) => {
      const add = viewOf(plan, 'job-notes', 1);
      add.fields = [
        { field: 'title', label: 'Title' },
        { field: 'state', label: 'State' },
      ];
      add.set = { tags: { const: 'a' }, body: { const: null } };
    });
    expect(expectDiagnostic(shapes, 'plan.set.value', `${at}/tags/const`).message).toContain(
      'takes array',
    );
    expect(expectDiagnostic(shapes, 'plan.set.value', `${at}/body/const`).message).toContain(
      'not null',
    );
  });

  it('takes set only on create views', () => {
    const result = checkStorage((plan) => {
      viewOf(plan, 'note-edit', 1).set = { done: { const: true } };
      viewOf(plan, 'open-notes', 0).set = { done: { const: true } };
    });
    expect(result.ok).toBe(false);
    expectDiagnostic(result, 'plan.view.members', '/pages/note-edit/views/1/set');
    expectDiagnostic(result, 'plan.view.members', '/pages/open-notes/view/set');
  });

  it('refuses queries on fields without an index', () => {
    const result = checkStorage((plan) => {
      viewOf(plan, 'open-notes', 0).where = { priority: { const: 1 } };
    });
    expect(
      expectDiagnostic(result, 'plan.query.not_indexed', '/pages/open-notes/view/where/priority')
        .alternative,
    ).toContain('`jobId`, `state`');
    const literal = checkStorage((plan) => {
      viewOf(plan, 'open-notes', 0).where = { state: { const: 'archived' } };
    });
    expectDiagnostic(literal, 'plan.binding.type_mismatch', '/pages/open-notes/view/where/state');
  });

  it('needs detail and edit records from the surface record context', () => {
    const result = checkStorage((plan) => {
      viewOf(plan, 'note-edit', 0).record = { context: 'jobId' };
      delete viewOf(plan, 'note-edit', 1).record;
    });
    expect(
      expectDiagnostic(result, 'plan.view.record_context', '/pages/note-edit/views/0/record')
        .alternative,
    ).toContain('recordId');
    expectDiagnostic(result, 'plan.view.record_context', '/pages/note-edit/views/1');
  });

  it('refuses members a view kind does not take, and record fields where there is no record', () => {
    const result = checkStorage((plan) => {
      viewOf(plan, 'note-edit', 1).where = { state: { const: 'open' } };
      viewOf(plan, 'job-notes', 1).links = [
        { label: 'Back', page: 'job-notes', context: { jobId: { field: 'jobId' } } },
      ];
    });
    expectDiagnostic(result, 'plan.view.members', '/pages/note-edit/views/1/where');
    expectDiagnostic(
      result,
      'plan.view.members',
      '/pages/job-notes/views/1/links/0/context/jobId/field',
    );
    const resource = check((plan) => {
      const list = plan.pages['list'];
      if (list) resourceView(list).fields = [{ label: 'Id', value: { record: 'id' } }];
    });
    expect(codes(resource)).toContain('plan.view.members /pages/list/view/fields/0/value');
  });

  it('checks view ids and the forms a page holds', () => {
    const result = checkStorage((plan) => {
      const views = pageOf(plan, 'job-marks').views ?? [];
      delete views[0]?.id;
      const [, add] = views;
      if (add) add.id = 'items';
      const job = pageOf(plan, 'job-notes').views ?? [];
      const [, create] = job;
      if (create) create.id = 'items';
    });
    expect(result.ok).toBe(false);
    expectDiagnostic(result, 'plan.view.id', '/pages/job-marks/views/0');
    expectDiagnostic(result, 'plan.view.id', '/pages/job-notes/views/1/id');
    const oneForm = storageHost((catalog) => {
      if (catalog.catalogVersion === 2 && catalog.storage)
        catalog.storage.limits['formsPerPage'] = 1;
    });
    const forms = checkStorage((plan) => {
      const page = pageOf(plan, 'job-notes');
      page.views = [
        ...(page.views ?? []),
        {
          id: 'more',
          kind: 'create',
          collection: 'notes',
          anchor: { context: 'jobId' },
          fields: [
            { field: 'title', label: 'Title' },
            { field: 'state', label: 'State' },
          ],
        },
      ];
    }, oneForm);
    expectDiagnostic(forms, 'plan.view.forms', '/pages/job-notes/views');
  });

  it('checks links: the target page and its route context', () => {
    const result = checkStorage((plan) => {
      const list = viewOf(plan, 'job-notes', 0);
      list.links = [
        { label: 'Edit', page: 'note-change', context: { recordId: { record: 'id' } } },
        { label: 'Other', page: 'note-edit', context: { noteId: { record: 'id' } } },
        { label: 'Count', page: 'note-edit', context: { recordId: { field: 'priority' } } },
      ];
    });
    expect(
      expectDiagnostic(result, 'plan.link.unknown_page', '/pages/job-notes/views/0/links/0/page')
        .alternative,
    ).toContain('`note-edit`');
    expect(
      expectDiagnostic(
        result,
        'plan.link.context',
        '/pages/job-notes/views/0/links/1/context/noteId',
      ).alternative,
    ).toContain('`recordId`');
    expectDiagnostic(
      result,
      'plan.binding.type_mismatch',
      '/pages/job-notes/views/0/links/2/context/recordId',
    );
  });

  it('refuses navigation to a page whose views read the route context', () => {
    const result = checkStorage((plan) => {
      pageOf(plan, 'job-notes').navigation = { label: 'Notes', order: 1 };
    });
    expect(result.ok).toBe(false);
    expectDiagnostic(result, 'plan.navigation.requires_context', '/pages/job-notes/navigation');
  });

  it('gives every collection diagnostic a stable code, a pointer and an alternative', () => {
    const result = checkStorage((plan) => {
      notes(plan).anchor.entity = 'vehicle';
      notes(plan).access = 'job-readonly';
      viewOf(plan, 'job-notes', 1).fields = [{ field: 'tags', label: 'Tags' }];
      viewOf(plan, 'open-notes', 0).where = { body: { const: 'x' } };
    });
    expect(result.ok).toBe(false);
    for (const d of result.diagnostics) {
      expect(d.code).toMatch(/^plan\.[a-z_.]+$/);
      expect(d.pointer).toMatch(/^(\/[^/]+)*$/);
      expect(d.alternative.length).toBeGreaterThan(10);
    }
  });

  it('does not depend on feature or collection names', () => {
    const renamed = checkStorage((plan) => {
      plan.feature.id = 'something-else';
    });
    expect(codes(renamed)).toEqual(codes(checkStorage()));
  });
});

const schema = (edit: (plan: Plan) => void) =>
  checkStorage(edit).diagnostics.map((d) => ({
    code: d.code,
    pointer: d.pointer,
    message: d.message,
    alternative: d.alternative,
  }));

describe('checkPlan schema diagnostics', () => {
  it('reports every schema problem once, each at its own pointer', () => {
    const result = schema((plan) => {
      Object.assign(pageOf(plan, 'open-notes'), { navigation: { label: 'Open notes' } });
      Object.assign(pageOf(plan, 'job-marks'), {
        navigation: { label: 'Marks', order: 2, placement: 'main' },
      });
      Object.assign(notes(plan).record.properties, { state: { enum: ['open', 'closed'] } });
    });
    expect(result).toEqual([
      {
        code: 'plan.schema',
        pointer: '/pages/open-notes/navigation',
        message: "must have required property 'order'",
        alternative: 'Add `order`: NavigationEntry takes `label`, `order`.',
      },
      {
        code: 'plan.schema',
        pointer: '/pages/job-marks/navigation/placement',
        message: "must NOT have additional property 'placement'",
        alternative: 'Remove `placement`: NavigationEntry takes `label`, `order`.',
      },
      {
        code: 'plan.schema',
        pointer: '/collections/notes/record/properties/state',
        message: "must have required property 'type'",
        alternative:
          'Add `type`: StringField takes `type`, `title`, `description`, `enum`, `const`, `minLength`, `maxLength`.',
      },
    ]);
  });

  it('explains a collection view by the collection view, a resource view by the resource view', () => {
    const collection = schema((plan) => {
      Object.assign(viewOf(plan, 'open-notes', 0), { sort: 'priority' });
    });
    expect(collection).toEqual([
      expect.objectContaining({
        pointer: '/pages/open-notes/view/sort',
        message: "must NOT have additional property 'sort'",
      }),
    ]);
    expect(collection[0]?.alternative).toMatch(/^Remove `sort`: CollectionView takes .*`set`/);
    expect(collection[0]?.message).not.toContain('source');
    const create = schema((plan) => {
      Object.assign(viewOf(plan, 'job-notes', 1), { kind: 'form' });
    });
    expect(create).toEqual([
      {
        code: 'plan.schema',
        pointer: '/pages/job-notes/views/1/kind',
        message: 'must be one of "list", "detail", "edit", "create", "action"',
        alternative: 'Use one of: "list", "detail", "edit", "create", "action".',
      },
    ]);
  });

  it('merges alternatives that fail for one reason, and keeps the stable code', () => {
    const literal = schema((plan) => {
      Object.assign(viewOf(plan, 'open-notes', 0), {
        where: { state: { const: ['open', 'closed'] } },
      });
    });
    expect(literal).toEqual([
      {
        code: 'plan.schema',
        pointer: '/pages/open-notes/view/where/state/const',
        message: 'must be string, number, boolean or null',
        alternative: 'Write a string, number, boolean or null value here.',
      },
    ]);
    const page = schema((plan) => {
      delete pageOf(plan, 'open-notes').view;
    });
    expect(page).toEqual([
      {
        code: 'plan.schema',
        pointer: '/pages/open-notes',
        message: "must have one of 'view', 'views'",
        alternative: 'Give it exactly one of `view`, `views`.',
      },
    ]);
  });
});

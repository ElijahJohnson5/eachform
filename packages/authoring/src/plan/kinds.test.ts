import { digestJson, parseDocument } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan, UiTree } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { checkPlan } from './check.ts';
import type { PlanCheck } from './check.ts';
import { lowerPlan } from './lower.ts';
import { referenceKey, referenceSource, referenceSources } from './references.ts';
import { storageHost, storagePlan } from './test-plans.ts';
import type { StorageHost } from './test-plans.ts';

// --- Field kinds (ADR-0035): checks and lowering ------------------------------------------------

/** The storage host with the kinds supported and `jobs.list` naming jobs by title. */
function kindHost(edit: (catalog: CapabilityCatalog) => void = () => undefined): StorageHost {
  return storageHost((catalog) => {
    const storage = catalog.storage;
    if (storage) {
      storage.fieldTypes = [...storage.fieldTypes, 'date', 'dateTime', 'longText', 'money'];
      storage.fieldTypes.push('reference');
    }
    const jobs = catalog.capabilities['resource:jobs.list'];
    const names = jobs?.relationships.find((relationship) => relationship.type === 'names');
    if (names) names.label = '/items/title';
    edit(catalog);
  });
}

const FIELDS = {
  due: { type: 'string', kind: 'date' },
  startsAt: { type: 'string', kind: 'dateTime' },
  details: { type: 'string', kind: 'longText', maxLength: 4000 },
  estimate: { type: 'integer', kind: 'money', currency: 'USD', minimum: 0 },
  job: { type: 'string', kind: 'reference', entity: 'job' },
  urgency: { type: 'string', enum: ['low', 'high'] },
} as const;

/** The storage plan with kinded fields on `notes`, shown in its list and asked in its create. */
function kindPlan(host: StorageHost, edit: (plan: FeaturePlan) => void = () => undefined) {
  const plan = storagePlan(host);
  const notes = plan.collections?.['notes'];
  if (!notes) throw new Error('no notes');
  Object.assign(notes.record.properties, structuredClone(FIELDS));
  const views = plan.pages['job-notes']?.views ?? [];
  const [list, create] = views;
  if (list?.kind !== 'list' || create?.kind !== 'create' || !('collection' in list)) {
    throw new Error('unexpected views');
  }
  list.fields = [
    { label: 'Title', value: { field: 'title' } },
    { label: 'Due', value: { field: 'due' } },
    { label: 'Estimate', value: { field: 'estimate' } },
    { label: 'Job', value: { field: 'job' } },
    { label: 'Details', value: { field: 'details' } },
  ];
  list.sort = { field: 'due' };
  if ('collection' in create) {
    create.fields = [
      { field: 'title', label: 'Title' },
      { field: 'state', label: 'State' },
      { field: 'due', label: 'Due' },
      { field: 'startsAt', label: 'Starts' },
      { field: 'details', label: 'Details' },
      { field: 'estimate', label: 'Estimate' },
      { field: 'job', label: 'Job' },
    ];
  }
  edit(plan);
  return plan;
}

function run(host: StorageHost, plan: FeaturePlan): PlanCheck {
  return checkPlan({
    plan,
    catalog: host.catalog,
    contract: host.contract,
  });
}

const codes = (result: PlanCheck): string[] =>
  result.diagnostics.map((d) => `${d.code} ${d.pointer}`);

function tree(host: StorageHost, plan: FeaturePlan, page: string): UiTree {
  const bundle = lowerPlan(plan, host.catalog);
  const file = bundle.files.find((f) => f.path === `pages/${page}.json`);
  if (file === undefined) throw new Error(`no page ${page}`);
  return parseDocument('ui-tree', new TextEncoder().encode(file.text));
}

/** Every object in a tree, depth first. */
function nodes(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (typeof value !== 'object' || value === null) return [];
  return [value, ...Object.values(value).flatMap(nodes)];
}

describe('reference sources', () => {
  it('derive from an authorable resource naming the entity with a label', () => {
    const host = kindHost();
    expect(referenceKey('user')).toBe('refUser');
    expect(referenceSource(host.catalog, 'job', 'custom.page')).toEqual({
      entity: 'job',
      resource: 'jobs.list',
      capability: 'resource:jobs.list',
      key: 'refJob',
      items: 'items',
      value: 'id',
      label: 'title',
      permissions: ['jobs.read'],
    });
    // Without a label a resource cannot show names: no source.
    expect(referenceSources(storageHost().catalog, 'job')).toEqual([]);
    // A surface that does not read the resource has none.
    expect(referenceSource(host.catalog, 'job', 'other.page')).toBeUndefined();
  });
});

describe('checkPlan with field kinds', () => {
  it('accepts dates, long text, amounts, references and a sort', () => {
    const host = kindHost();
    expect(codes(run(host, kindPlan(host)))).toEqual([]);
  });

  it('refuses kinds the host does not support, failing closed', () => {
    const host = storageHost((catalog) => {
      const names = catalog.capabilities['resource:jobs.list']?.relationships[0];
      if (names) names.label = '/items/title';
    });
    const result = run(host, kindPlan(host));
    expect(result.ok).toBe(false);
    const unsupported = result.diagnostics.filter((d) => d.code === 'plan.field.kind_unsupported');
    expect(unsupported.map((d) => d.pointer)).toEqual([
      '/collections/notes/record/properties/due/kind',
      '/collections/notes/record/properties/startsAt/kind',
      '/collections/notes/record/properties/details/kind',
      '/collections/notes/record/properties/estimate/kind',
      '/collections/notes/record/properties/job/kind',
    ]);
    expect(unsupported[0]?.alternative).toContain('update the host SDK');
  });

  it('refuses a reference to an entity no resource lists by name', () => {
    const host = kindHost();
    const result = run(
      host,
      kindPlan(host, (plan) => {
        const job = plan.collections?.['notes']?.record.properties['job'];
        if (job?.type === 'string') job.entity = 'user';
      }),
    );
    const found = result.diagnostics.find((d) => d.code === 'plan.reference.unresolvable');
    expect(found?.pointer).toBe('/collections/notes/record/properties/job/entity');
    expect(found?.alternative).toBe('Refer to an entity the host lists: `job`.');
  });

  it('refuses a reference on a surface that reads no resource listing its entity', () => {
    const host = kindHost((catalog) => {
      const surface = catalog.capabilities['pageSurface:custom.page'];
      if (surface) {
        surface.relationships = surface.relationships.filter((r) => r.type !== 'reads');
      }
    });
    const result = run(host, kindPlan(host));
    expect(codes(result)).toContain(
      'plan.reference.not_on_surface /pages/job-notes/views/0/fields/3/value',
    );
    expect(codes(result)).toContain(
      'plan.reference.not_on_surface /pages/job-notes/views/1/fields/6/field',
    );
  });

  it('refuses a sort by an unknown or structured field, and a sort outside a list', () => {
    const host = kindHost();
    const unknown = run(
      host,
      kindPlan(host, (plan) => {
        const list = plan.pages['job-notes']?.views?.[0];
        if (list && 'fields' in list && 'collection' in list) list.sort = { field: 'tags' };
      }),
    );
    const sort = unknown.diagnostics.find((d) => d.code === 'plan.sort.field');
    expect(sort?.message).toBe('a list cannot be sorted by `tags`, a array field');
    expect(sort?.alternative).toContain('`due`');
    const detail = run(
      host,
      kindPlan(host, (plan) => {
        const shown = plan.pages['note-edit']?.views?.[0];
        if (shown && 'fields' in shown && 'collection' in shown) shown.sort = { field: 'due' };
      }),
    );
    expect(codes(detail)).toContain('plan.view.members /pages/note-edit/views/0/sort');
  });
});

describe('lowerPlan with field kinds', () => {
  it('lowers kinded controls, display formats, the reference source and the sort', () => {
    const host = kindHost();
    const plan = kindPlan(host);
    expect(run(host, plan).ok).toBe(true);
    const page = tree(host, plan, 'job-notes');
    expect(page.data?.['refJob']).toEqual({ resource: 'jobs.list', input: {} });
    expect(page.data?.['items']).toMatchObject({
      query: { collection: 'notes', orderBy: { field: 'due' } },
    });
    const all = nodes(page.root);
    const options = { items: { bind: 'data.refJob.items' }, value: 'id', label: 'title' };
    for (const node of [
      { type: 'dateInput', name: 'due', label: 'Due' },
      { type: 'dateTimeInput', name: 'startsAt', label: 'Starts' },
      { type: 'textArea', name: 'details', label: 'Details', maxLength: 4000 },
      { type: 'moneyInput', name: 'estimate', label: 'Estimate', currency: 'USD', min: 0 },
      { type: 'referenceSelect', name: 'job', label: 'Job', entity: 'job', options },
    ]) {
      expect(all).toContainEqual(expect.objectContaining(node));
    }
    for (const row of [
      { label: 'Title', value: { bind: 'item.body.title' } },
      { label: 'Due', value: { bind: 'item.body.due' }, format: { kind: 'date' } },
      {
        label: 'Estimate',
        value: { bind: 'item.body.estimate' },
        format: { kind: 'money', currency: 'USD' },
      },
      {
        label: 'Job',
        value: { bind: 'item.body.job' },
        format: { kind: 'reference', entity: 'job', options },
      },
      { label: 'Details', value: { bind: 'item.body.details' }, format: { kind: 'longText' } },
    ]) {
      expect(all).toContainEqual(row);
    }
    const { manifest } = lowerPlan(plan, host.catalog);
    expect(Object.keys(manifest.requires.resources ?? {})).toEqual(['jobs.list']);
  });

  it('is deterministic, and leaves plans without kinds as they were', () => {
    const host = kindHost();
    const plan = kindPlan(host);
    expect(digestJson(lowerPlan(plan, host.catalog))).toBe(
      digestJson(lowerPlan(structuredClone(plan), host.catalog)),
    );
    const plain = storagePlan(host);
    const json = JSON.stringify(lowerPlan(plain, host.catalog).files);
    expect(json).not.toContain('"format"');
    expect(json).not.toContain('orderBy');
    expect(json).not.toContain('refJob');
  });
});

/** The kind plan whose list also shows `urgency`, labelled by `options` when given. */
function choicePlan(host: StorageHost, options?: Record<string, string>): FeaturePlan {
  return kindPlan(host, (plan) => {
    const list = plan.pages['job-notes']?.views?.[0];
    if (list?.kind !== 'list' || !('collection' in list)) throw new Error('no list');
    const shown = { label: 'Urgency', value: { field: 'urgency' } };
    list.fields.push(options === undefined ? shown : { ...shown, options });
  });
}

describe('choice labels in lists and details', () => {
  it('show the label of a labelled choice, and an unlabelled one as before', () => {
    const host = kindHost();
    const labelled = choicePlan(host, { low: 'Low', high: 'Needs it today' });
    expect(run(host, labelled).ok).toBe(true);
    expect(nodes(tree(host, labelled, 'job-notes').root)).toContainEqual({
      label: 'Urgency',
      value: { bind: 'item.body.urgency' },
      format: { kind: 'choice', labels: { low: 'Low', high: 'Needs it today' } },
    });
    expect(nodes(tree(host, choicePlan(host), 'job-notes').root)).toContainEqual({
      label: 'Urgency',
      value: { bind: 'item.body.urgency' },
    });
  });

  it('refuse labels for values the field lacks, or for a field that is no choice', () => {
    const host = kindHost();
    const unknown = run(host, choicePlan(host, { urgent: 'Urgent' }));
    expect(codes(unknown)).toContain(
      'plan.field.options /pages/job-notes/views/0/fields/5/options',
    );
    const plain = kindPlan(host, (plan) => {
      const list = plan.pages['job-notes']?.views?.[0];
      if (list?.kind !== 'list' || !('collection' in list)) throw new Error('no list');
      list.fields.push({ label: 'Due', value: { field: 'due' }, options: { x: 'X' } });
      list.fields.push({ label: 'Note', value: { const: 'x' }, options: { x: 'X' } });
    });
    expect(codes(run(host, plain))).toEqual([
      'plan.field.options /pages/job-notes/views/0/fields/5/options',
      'plan.field.options /pages/job-notes/views/0/fields/6/options',
    ]);
  });
});

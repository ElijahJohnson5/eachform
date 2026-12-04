import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { digestJson, parseDocument } from '@eachform/protocol';
import type { FeaturePlan, UiTree } from '@eachform/protocol';
import { createEachformServer, jsonSchema } from '@eachform/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { run } from '../cli.ts';
import type { CliIo } from '../cli.ts';
import { checkPlan } from './check.ts';
import { lowerPlan } from './lower.ts';
import type { LoweredBundle } from './lower.ts';
import { resourceView, storageHost, storagePlan } from './test-plans.ts';

function host() {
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
    version: '1.2.0',
    description: 'Jobs.',
    input: jsonSchema({
      type: 'object',
      additionalProperties: false,
      properties: { status: { enum: ['scheduled', 'completed'] } },
    }),
    output: jsonSchema({
      type: 'object',
      required: ['items'],
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: { title: { type: 'string' }, status: { type: 'string' } },
          },
        },
      },
    }),
    permissions: ['jobs.read'],
    catalog: { authorable: true },
    authorize: () => true,
    resolve: () => ({ items: [] }),
  });
  server.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'Pages.',
    context: jsonSchema({ type: 'object', additionalProperties: false, properties: {} }),
    permissions: ['jobs.read'],
    resources: ['jobs.list'],
    navigation: { placement: 'main', description: 'Main navigation' },
    authorize: () => true,
    catalog: { authorable: true },
  });
  return { contract: server.exportContract(), catalog: server.exportCatalog() };
}

const HOST = host();

const PLAN: FeaturePlan = {
  planVersion: 1,
  feature: { id: 'scheduled-jobs', version: '1.0.0' },
  pins: { catalog: HOST.catalog.digest, contract: HOST.contract.digest },
  permissions: ['jobs.read'],
  pages: {
    list: {
      surface: 'custom.page',
      slug: 'scheduled-jobs',
      title: 'Scheduled jobs',
      navigation: { label: 'Scheduled jobs', order: 10 },
      audience: { roles: ['supervisor'] },
      view: {
        kind: 'list',
        source: { resource: 'jobs.list', input: { status: { const: 'scheduled' } } },
        items: 'items',
        fields: [
          { label: 'Job', value: { field: 'title' } },
          { label: 'Status', value: { field: 'status' }, display: 'badge' },
        ],
      },
    },
  },
};

describe('lowerPlan', () => {
  it('lowers a plan to a manifest with pages and protocol UI trees', () => {
    const bundle = lowerPlan(PLAN, HOST.catalog.catalog);
    expect(bundle.manifest).toMatchObject({
      id: 'scheduled-jobs',
      requires: { resources: { 'jobs.list': '^1.2.0' }, pageSurfaces: { 'custom.page': '^1.0.0' } },
      permissions: ['jobs.read'],
      ui: {},
      logic: {},
      pages: {
        list: {
          surface: 'custom.page',
          slug: 'scheduled-jobs',
          navigation: { label: 'Scheduled jobs', order: 10 },
          audience: { roles: ['supervisor'] },
          ui: { path: 'pages/list.json' },
        },
      },
    });
    expect(bundle.files.map((file) => file.path)).toEqual(['manifest.json', 'pages/list.json']);
    const tree = parseDocument('ui-tree', new TextEncoder().encode(bundle.files[1]?.text));
    expect(tree.data).toEqual({ view: { resource: 'jobs.list', input: { status: 'scheduled' } } });
    expect(tree.root).toMatchObject({ type: 'list', items: { bind: 'data.view.items' } });
    expect(bundle.manifest.pages?.['list']?.ui.digest).toBe(digestJson(tree));
    parseDocument('feature-manifest', new TextEncoder().encode(bundle.files[0]?.text));
  });

  it('is deterministic: same plan, same bytes, whatever the member order', () => {
    const first = lowerPlan(PLAN, HOST.catalog.catalog);
    const shuffled = JSON.parse(JSON.stringify(PLAN, Object.keys(PLAN).toReversed()));
    const again = lowerPlan({ ...shuffled, ...PLAN }, HOST.catalog.catalog);
    expect(again.files).toEqual(first.files);
    expect(again.manifestDigest).toBe(first.manifestDigest);
  });
});

/** Form ids in a tree, in document order. */
function formIds(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(formIds);
  if (typeof node !== 'object' || node === null) return [];
  const type: unknown = Reflect.get(node, 'type');
  const id: unknown = Reflect.get(node, 'id');
  const own = type === 'form' && typeof id === 'string' ? [id] : [];
  return [...own, ...Object.values(node).flatMap(formIds)];
}

/** The lowered UI tree of `page`. */
function treeOf(bundle: LoweredBundle, page: string): UiTree {
  const file = bundle.files.find((f) => f.path === `pages/${page}.json`);
  return parseDocument('ui-tree', new TextEncoder().encode(file?.text));
}

describe('lowerPlan with collections', () => {
  const v2 = storageHost();

  it('lowers collections to storage and views to queries, records and forms', () => {
    const plan = storagePlan(v2);
    expect(checkPlan({ plan, catalog: v2.catalog, contract: v2.contract }).ok).toBe(true);
    const bundle = lowerPlan(plan, v2.catalog);
    expect(bundle.files.map((file) => file.path)).toEqual([
      'manifest.json',
      'pages/job-marks.json',
      'pages/job-notes.json',
      'pages/note-edit.json',
      'pages/open-notes.json',
      'storage.json',
    ]);
    const storage = parseDocument(
      'feature-storage',
      new TextEncoder().encode(bundle.files.at(-1)?.text),
    );
    expect(Object.keys(storage.collections)).toEqual(['marks', 'notes']);
    expect(storage.collections['notes']).toMatchObject({
      version: 1,
      indexes: ['jobId', 'state'],
      access: { class: 'job-anchored', anchor: 'jobId' },
    });
    expect(bundle.manifest.storage).toEqual({ path: 'storage.json', digest: digestJson(storage) });
    expect(bundle.manifest.requires).toEqual({
      slots: {},
      resources: {},
      actions: {},
      hooks: {},
      components: {},
      pageSurfaces: { 'custom.page': '^1.0.0' },
    });

    const notes = treeOf(bundle, 'job-notes');
    expect(notes.data).toEqual({
      items: {
        query: { collection: 'notes', where: { jobId: { bind: 'slot.jobId' } }, limit: 50 },
      },
    });
    expect(notes.root).toMatchObject({ type: 'stack', gap: 'lg' });
    const [list, create] = notes.root.type === 'stack' ? notes.root.children : [];
    expect(list).toMatchObject({
      type: 'stack',
      children: [
        { type: 'text', value: 'Notes', tone: 'strong' },
        {
          type: 'list',
          items: { bind: 'data.items.items' },
          item: {
            type: 'stack',
            children: [
              { type: 'stack' },
              {
                type: 'link',
                label: 'Edit',
                page: 'note-edit',
                context: { recordId: { bind: 'item.id' } },
              },
            ],
          },
        },
      ],
    });
    expect(JSON.stringify(list)).toContain('"item.body.title"');
    expect(create).toMatchObject({
      type: 'stack',
      children: [
        { type: 'text', value: 'Add a note' },
        {
          type: 'form',
          id: 'add',
          submit: { createRecord: { collection: 'notes', set: { jobId: { bind: 'slot.jobId' } } } },
          submitLabel: 'Add note',
          children: [
            { type: 'input', inputType: 'text', name: 'title', label: 'Title', maxLength: 120 },
            { type: 'input', inputType: 'text', name: 'body', maxLength: 500 },
            { type: 'input', inputType: 'number', name: 'priority', min: 1, max: 5 },
            { type: 'checkbox', name: 'done', label: 'Done' },
            {
              type: 'select',
              name: 'state',
              options: [
                { value: 'open', label: 'Open' },
                { value: 'closed', label: 'Closed' },
              ],
            },
          ],
        },
      ],
    });

    const edit = treeOf(bundle, 'note-edit');
    const locator = { collection: 'notes', id: { bind: 'slot.recordId' } };
    expect(edit.data).toEqual({ shown: { record: locator }, change: { record: locator } });
    const text = JSON.stringify(edit.root);
    expect(text).toContain('{"bind":"data.shown.body.jobId"}');
    expect(text).toContain('{"bind":"data.shown.updatedAt"}');
    expect(text).toContain(
      '"submit":{"saveRecord":{"collection":"notes","id":{"bind":"slot.recordId"}}}',
    );
    expect(text).toContain('"value":{"bind":"data.change.body.title"}');
    expect(text).toContain(
      '{"context":{"jobId":{"bind":"data.shown.body.jobId"}},"label":"Back","page":"job-notes","type":"link"}',
    );

    const open = treeOf(bundle, 'open-notes');
    expect(open.data).toEqual({
      view: { query: { collection: 'notes', where: { state: 'open' }, limit: 20 } },
    });
  });

  it('lowers a create view’s set into createRecord.set beside the anchor, in field order', () => {
    const plan = storagePlan(v2);
    const add = plan.pages['job-notes']?.views?.[1];
    if (!add || !('collection' in add)) throw new Error('no create view');
    add.fields = [{ field: 'title', label: 'Title' }];
    // Written out of field order: the lowering sorts them.
    add.set = { state: { const: 'open' }, done: { const: false }, priority: { const: 3 } };
    expect(checkPlan({ plan, catalog: v2.catalog, contract: v2.contract }).ok).toBe(true);
    const bundle = lowerPlan(plan, v2.catalog);
    const text = bundle.files.find((file) => file.path === 'pages/job-notes.json')?.text ?? '';
    const form = JSON.stringify(treeOf(bundle, 'job-notes').root);
    expect(form).toContain(
      '"submit":{"createRecord":{"collection":"notes","set":{"done":false,"jobId":{"bind":"slot.jobId"},"priority":3,"state":"open"}}}',
    );
    // The fixed fields have no control; the asked-for one does.
    expect(form).not.toContain('"name":"state"');
    expect(form).toContain('"name":"title"');
    // Same plan, same bytes, whatever order set was written in.
    add.set = { priority: { const: 3 }, state: { const: 'open' }, done: { const: false } };
    const again = lowerPlan(plan, v2.catalog);
    expect(again.files.find((file) => file.path === 'pages/job-notes.json')?.text).toBe(text);
    expect(again.manifestDigest).toBe(bundle.manifestDigest);
  });

  it('lowers a plan without set exactly as before set existed (anchor only)', () => {
    const plan = storagePlan(v2);
    const bundle = lowerPlan(plan, v2.catalog);
    expect(JSON.stringify(treeOf(bundle, 'job-marks').root)).toContain(
      '"createRecord":{"collection":"marks","set":{"jobId":{"bind":"slot.jobId"}}}',
    );
  });

  it('is deterministic, and labels change neither storage nor data keys nor form ids', () => {
    const first = lowerPlan(storagePlan(v2), v2.catalog);
    const again = lowerPlan(storagePlan(v2), v2.catalog);
    expect(again.files).toEqual(first.files);
    const relabelled = storagePlan(v2);
    for (const page of Object.values(relabelled.pages)) {
      if (!page) continue;
      page.title = `${page.title} (renamed)`;
      for (const view of page.views ?? (page.view ? [page.view] : [])) {
        for (const field of view.fields) field.label = `${field.label}!`;
        if ('submitLabel' in view && view.submitLabel !== undefined) view.submitLabel = 'Go';
      }
    }
    const renamed = lowerPlan(relabelled, v2.catalog);
    expect(renamed.files.at(-1)).toEqual(first.files.at(-1));
    expect(formIds(treeOf(first, 'job-notes').root)).toEqual(['add']);
    expect(renamed.manifest.storage).toEqual(first.manifest.storage);
    for (const id of Object.keys(relabelled.pages)) {
      const before = treeOf(first, id);
      const after = treeOf(renamed, id);
      expect(Object.keys(after.data)).toEqual(Object.keys(before.data));
      expect(after.data).toEqual(before.data);
      expect(formIds(after.root)).toEqual(formIds(before.root));
    }
  });

  it('writes storage.json with the bundle', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'eachform-plan-storage-'));
    try {
      const plan = storagePlan(v2);
      await writeFile(join(dir, 'catalog.json'), JSON.stringify(v2.catalog));
      await writeFile(join(dir, 'contract.json'), JSON.stringify(v2.contract));
      await writeFile(join(dir, 'plan.json'), JSON.stringify(plan));
      const lines: string[] = [];
      const io: CliIo = {
        stdout: (line: string) => lines.push(line),
        stderr: (line: string) => lines.push(line),
        sleep: async () => undefined,
        now: () => 0,
        env: {},
        home: '/nonexistent',
        readStdin: async () => '',
      };
      const target = join(dir, 'bundle');
      const args = [
        '--catalog',
        join(dir, 'catalog.json'),
        '--contract',
        join(dir, 'contract.json'),
      ];
      expect(
        await run(['plan', 'build', join(dir, 'plan.json'), ...args, '--out', target], io),
      ).toBe(0);
      expect((await readdir(target)).toSorted()).toEqual([
        'manifest.json',
        'pages',
        'storage.json',
      ]);
      const manifest = parseDocument(
        'feature-manifest',
        await readFile(join(target, 'manifest.json')),
      );
      const storage = JSON.parse(await readFile(join(target, 'storage.json'), 'utf8'));
      expect(manifest.storage?.digest).toBe(digestJson(storage));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('eachform plan', () => {
  let dir: string;
  let out: string[];
  let err: string[];
  const io: CliIo = {
    stdout: (line: string) => out.push(line),
    stderr: (line: string) => err.push(line),
    sleep: async () => undefined,
    now: () => 0,
    env: {},
    home: '/nonexistent',
    readStdin: async () => '',
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'eachform-plan-'));
    out = [];
    err = [];
    await writeFile(join(dir, 'catalog.json'), HOST.catalog.canonicalJson);
    await writeFile(join(dir, 'contract.json'), HOST.contract.canonicalJson);
    await writeFile(join(dir, 'plan.json'), JSON.stringify(PLAN));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const files = (): string[] => [
    '--catalog',
    join(dir, 'catalog.json'),
    '--contract',
    join(dir, 'contract.json'),
  ];

  it('checks and builds a plan into a bundle directory', async () => {
    expect(await run(['plan', 'check', join(dir, 'plan.json'), ...files()], io)).toBe(0);
    expect(out.at(-1)).toBe(`plan ok (catalog ${HOST.catalog.digest})`);
    const target = join(dir, 'bundle');
    expect(
      await run(['plan', 'build', join(dir, 'plan.json'), ...files(), '--out', target], io),
    ).toBe(0);
    expect((await readdir(target)).toSorted()).toEqual(['manifest.json', 'pages']);
    const manifest = await readFile(join(target, 'manifest.json'), 'utf8');
    expect(out.at(-1)).toBe(`manifest ${digestJson(JSON.parse(manifest))}`);
  });

  it('prints each diagnostic with its pointer and alternative and exits 1', async () => {
    const plan = structuredClone(PLAN);
    const page = plan.pages['list'];
    if (page) resourceView(page).source.resource = 'jobs.export';
    await writeFile(join(dir, 'plan.json'), JSON.stringify(plan));
    const target = join(dir, 'bundle');
    expect(
      await run(['plan', 'build', join(dir, 'plan.json'), ...files(), '--out', target], io),
    ).toBe(1);
    expect(out).toEqual([
      'error plan.capability.unavailable at /pages/list/view/source/resource: resource `jobs.export` is not in the catalog',
      '  instead: Read one of the resources this surface offers: `jobs.list`.',
    ]);
    expect(err).toEqual(['error: the plan has errors (see above); nothing written']);
    await expect(readdir(target)).rejects.toThrow(/ENOENT/);
  });

  it('needs --catalog and --contract', async () => {
    expect(await run(['plan', 'check', join(dir, 'plan.json')], io)).toBe(2);
    expect(err).toEqual(['error: --catalog is required']);
  });
});

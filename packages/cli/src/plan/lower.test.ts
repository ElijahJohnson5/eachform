import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { digestJson, parseDocument } from '@eachform/protocol';
import type { FeaturePlan } from '@eachform/protocol';
import { createEachformServer, jsonSchema } from '@eachform/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { run } from '../cli.ts';
import type { CliIo } from '../cli.ts';
import { lowerPlan } from './lower.ts';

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
    if (page) page.view.source.resource = 'jobs.export';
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

// `eachform plan check` and `eachform plan build` through the CLI entry point: exit codes, printed
// diagnostics and digests, and the files written. The checker and the lowering themselves are
// tested next to their source; these tests cover the command wrapper around them.
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { digestJson, parseDocument } from '@eachform/protocol';
import type { FeaturePlan, PlanView, ResourceView } from '@eachform/protocol';
import { createEachformServer, jsonSchema } from '@eachform/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { run } from '../cli.ts';
import type { CliIo } from '../cli.ts';

const eachform = new URL('../../../../apps/reference-field-service/eachform/', import.meta.url);
const path = (relative: string): string => new URL(relative, eachform).pathname;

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

/** A page's single `view`, as a resource view (the tests edit it in place). */
function resourceView(page: NonNullable<FeaturePlan['pages'][string]>): ResourceView {
  const view: PlanView | undefined = page.view;
  if (view === undefined || !Object.hasOwn(view, 'source')) {
    throw new Error('the page has no single resource view');
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed by `source` above
  return view as ResourceView;
}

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
    expect(err[0]).toBe('error[EF0001]: the plan has errors (see above); nothing written');
    await expect(readdir(target)).rejects.toThrow(/ENOENT/);
  });

  it('needs --catalog and --contract', async () => {
    expect(await run(['plan', 'check', join(dir, 'plan.json')], io)).toBe(2);
    expect(err[0]).toMatch(/^error\[EF0002\]: --catalog is required/u);
  });

  it('writes storage.json with the bundle', async () => {
    const target = join(dir, 'bundle');
    const args = [
      '--catalog',
      path('contracts/fieldservice.catalog.json'),
      '--contract',
      path('contracts/fieldservice.contract.json'),
    ];
    const plan = path('plans/equipment-management.plan.json');
    expect(await run(['plan', 'build', plan, ...args, '--out', target], io)).toBe(0);
    expect((await readdir(target)).toSorted()).toEqual(['manifest.json', 'pages', 'storage.json']);
    const manifest = parseDocument(
      'feature-manifest',
      await readFile(join(target, 'manifest.json')),
    );
    const storage = JSON.parse(await readFile(join(target, 'storage.json'), 'utf8'));
    expect(manifest.storage?.digest).toBe(digestJson(storage));
  });
});

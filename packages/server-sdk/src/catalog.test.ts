import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { validateValue } from '@eachform/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { EachformConfigError } from './errors.ts';
import { createEachformServer } from './server.ts';
import type { EachformServer } from './server.ts';
import { captureLogger } from './testing.ts';

const SECRET = 'sk_live_do_not_export';

function build(): EachformServer {
  const server = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    runtime: { url: 'http://127.0.0.1:1', keyId: 'k', secret: '00'.repeat(32) },
    permissions: {
      'jobs.read': { description: 'Read jobs' },
      'jobs.complete': { description: 'Complete jobs' },
    },
    logger: captureLogger().logger,
  });
  server.resource('jobs.list', {
    version: '1.0.0',
    description: 'Jobs the signed-in user can see.',
    input: z.strictObject({ status: z.enum(['scheduled', 'completed']).optional() }),
    output: z.strictObject({
      items: z.array(z.strictObject({ id: z.string(), title: z.string(), valueCents: z.int() })),
    }),
    permissions: ['jobs.read'],
    authorize: () => true,
    resolve: () => ({ items: [], token: SECRET }),
    catalog: {
      authorable: true,
      meaning: 'valueCents is the quoted value in US cents.',
      relationships: [
        { type: 'names', field: '/items/id', entity: 'job', target: 'resource:jobs.get' },
      ],
    },
  });
  server.resource('jobs.get', {
    version: '1.0.0',
    description: 'One job.',
    input: z.strictObject({ jobId: z.string() }),
    output: z.strictObject({ id: z.string() }),
    // Opted in but no permissions: not authorable, with a diagnostic.
    catalog: { authorable: true },
    authorize: () => true,
    resolve: () => ({ id: 'x' }),
  });
  server.resource('jobs.search', {
    version: '1.0.0',
    description: 'Search jobs.',
    // A refinement the exported schema cannot carry.
    input: z.strictObject({ q: z.string().refine((value) => value.length > 2) }),
    output: z.strictObject({ ids: z.array(z.string()) }),
    permissions: ['jobs.read'],
    catalog: { authorable: true },
    authorize: () => true,
    resolve: () => ({ ids: [] }),
  });
  server.action('jobs.complete', {
    version: '1.0.0',
    description: 'Complete a job.',
    input: z.strictObject({ jobId: z.string() }),
    output: z.strictObject({ ok: z.boolean() }),
    permissions: ['jobs.complete'],
    catalog: { authorable: true },
    authorize: () => true,
    run: () => ({ ok: true }),
  });
  server.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'A feature page under /custom/<slug>.',
    context: z.strictObject({ jobId: z.string().optional() }),
    permissions: ['jobs.read'],
    resources: ['jobs.list', 'jobs.get'],
    navigation: { placement: 'main', description: 'Main navigation' },
    authorize: () => true,
    catalog: {
      authorable: true,
      relationships: [
        { type: 'names', field: '/jobId', entity: 'job', target: 'resource:jobs.get' },
      ],
    },
  });
  return server;
}

let server: EachformServer;
beforeEach(() => {
  server = build();
});

describe('exportCatalog', () => {
  it('derives capabilities from the registrations and pins the contract digest', () => {
    const { catalog, digest } = server.exportCatalog();
    validateValue('capability-catalog', catalog);
    expect(catalog.contract).toBe(server.exportContract().digest);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Object.keys(catalog.capabilities).toSorted()).toEqual([
      'action:jobs.complete',
      'navigation:custom.page',
      'pageSurface:custom.page',
      'resource:jobs.get',
      'resource:jobs.list',
      'resource:jobs.search',
    ]);
    expect(catalog.capabilities['resource:jobs.list']).toMatchObject({
      authorable: true,
      permissions: ['jobs.read'],
      meaning: 'valueCents is the quoted value in US cents.',
      schemas: { input: 'resource.jobs.list.input', output: 'resource.jobs.list.output' },
      relationships: [
        { type: 'names', field: '/items/id', entity: 'job', target: 'resource:jobs.get' },
      ],
    });
    expect(catalog.capabilities['pageSurface:custom.page']?.relationships).toEqual([
      { type: 'reads', target: 'resource:jobs.list' },
      { type: 'reads', target: 'resource:jobs.get' },
      { type: 'names', field: '/jobId', entity: 'job', target: 'resource:jobs.get' },
    ]);
    expect(catalog.capabilities['navigation:custom.page']).toMatchObject({
      authorable: true,
      relationships: [{ type: 'opens', target: 'pageSurface:custom.page' }],
    });
    expect(catalog.renderer.pageNodes).not.toContain('form');
    expect(catalog.renderer.pageNodes).not.toContain('button');
    expect(catalog.renderer.nodes).toContain('button');
  });

  it('leaves unknown permissions and meaning out of the authorable surface, with fixes', () => {
    const { catalog } = server.exportCatalog();
    const codes = catalog.diagnostics.map((d) => `${d.capability} ${d.code}`);
    expect(catalog.capabilities['resource:jobs.get']?.authorable).toBe(false);
    expect(codes).toContain('resource:jobs.get catalog.permissions_unknown');
    expect(catalog.capabilities['resource:jobs.search']?.authorable).toBe(false);
    expect(codes).toContain('resource:jobs.search catalog.meaning_unknown');
    expect(catalog.capabilities['action:jobs.complete']?.authorable).toBe(false);
    expect(codes).toContain('action:jobs.complete catalog.action_not_authorable');
    for (const diagnostic of catalog.diagnostics) expect(diagnostic.fix).toBeTruthy();
  });

  it('drops a relationship that does not resolve, with a diagnostic', () => {
    server.resource('jobs.count', {
      version: '1.0.0',
      description: 'Count jobs.',
      input: z.strictObject({}),
      output: z.strictObject({ count: z.int() }),
      permissions: ['jobs.read'],
      catalog: {
        authorable: true,
        relationships: [
          { type: 'names', field: '/missing', entity: 'job' },
          { type: 'names', field: '/count', entity: 'job', target: 'resource:jobs.nope' },
        ],
      },
      authorize: () => true,
      resolve: () => ({ count: 0 }),
    });
    const { catalog } = server.exportCatalog();
    expect(catalog.capabilities['resource:jobs.count']?.relationships).toEqual([]);
    expect(
      catalog.diagnostics.filter((d) => d.capability === 'resource:jobs.count').map((d) => d.code),
    ).toEqual(['catalog.relationship_invalid', 'catalog.relationship_invalid']);
  });

  it('never contains resolvers, secrets or the runtime', () => {
    const { canonicalJson } = server.exportCatalog();
    expect(canonicalJson).not.toContain(SECRET);
    expect(canonicalJson).not.toContain('127.0.0.1');
    expect(canonicalJson).not.toContain('resolve');
  });

  it('is deterministic whatever the registration order', () => {
    const first = server.exportCatalog();
    expect(build().exportCatalog().digest).toBe(first.digest);
  });

  it('refuses malformed catalog options at registration', () => {
    expect(() =>
      server.resource('bad.one', {
        version: '1.0.0',
        description: 'Bad.',
        input: z.strictObject({}),
        output: z.strictObject({}),
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately invalid
        catalog: { authorable: 'yes' as unknown as boolean },
        authorize: () => true,
        resolve: () => ({}),
      }),
    ).toThrow(EachformConfigError);
  });
});

describe('writeCatalog and checkCatalog', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'eachform-catalog-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes a drift-checkable file', async () => {
    const file = join(dir, 'catalog.json');
    expect(await server.checkCatalog(file)).toMatchObject({ upToDate: false, problem: 'missing' });
    const written = await server.writeCatalog(file);
    expect(await server.checkCatalog(file)).toEqual({ upToDate: true, digest: written.digest });
    const text = await readFile(file, 'utf8');
    await writeFile(file, text.replace('One job.', 'Another job.'));
    expect(await server.checkCatalog(file)).toMatchObject({
      upToDate: false,
      problem: 'different',
    });
    await writeFile(file, '{');
    expect(await server.checkCatalog(file)).toMatchObject({ problem: 'unreadable' });
  });
});

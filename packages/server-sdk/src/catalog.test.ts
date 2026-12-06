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
    context: z.strictObject({ jobId: z.string().optional(), recordId: z.string().optional() }),
    permissions: ['jobs.read'],
    resources: ['jobs.list', 'jobs.get'],
    navigation: { placement: 'main', description: 'Main navigation' },
    recordContext: 'recordId',
    accessClasses: {
      'job-anchored': {
        description: 'Records about a job, visible to whoever can see the job.',
        anchor: { entity: 'job', context: 'jobId' },
        operations: ['update', 'read', 'list', 'create'],
        roles: { create: ['technician', 'supervisor'] },
        authorize: () => true,
      },
    },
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
    // Catalog version 2: page forms write records, links open the feature's other pages.
    expect(catalog.catalogVersion).toBe(2);
    expect(catalog.renderer.pageNodes).toContain('form');
    expect(catalog.renderer.pageNodes).toContain('link');
    expect(catalog.renderer.pageNodes).not.toContain('button');
    expect(catalog.renderer.nodes).toContain('button');
    // Storage support, with the surface's access classes and never their `authorize`.
    expect(catalog.storage?.viewKinds).toEqual([
      'action',
      'board',
      'create',
      'detail',
      'edit',
      'list',
      'summary',
    ]);
    expect(catalog.storage?.limits['listLimit']).toBe(50);
    expect(catalog.storage?.limits['summaryTiles']).toBe(6);
    expect(catalog.renderer.nodes).toContain('summary');
    expect(catalog.renderer.nodes).toContain('board');
    expect(catalog.storage?.limits['boardColumns']).toBe(12);
    expect(catalog.storage?.surfaces).toEqual({
      'custom.page': {
        recordContext: 'recordId',
        accessClasses: {
          'job-anchored': {
            description: 'Records about a job, visible to whoever can see the job.',
            anchor: { entity: 'job', context: 'jobId' },
            operations: ['create', 'list', 'read', 'update'],
            roles: { create: ['technician', 'supervisor'] },
          },
        },
      },
    });
  });

  it('offers an opted-in guard hook without permissions; a hook not opted in says how (ADR-0022)', () => {
    const hook = {
      version: '1.0.0',
      description: 'Before a job completes.',
      input: z.strictObject({ job: z.strictObject({ kind: z.enum(['a', 'b']) }) }),
      mode: 'guard',
      failurePolicy: 'deny',
      deadlineMs: 50,
    } as const;
    server.hook('job.beforeComplete', {
      ...hook,
      catalog: { authorable: true, meaning: 'Rules here can only deny.' },
    });
    server.hook('job.beforeCancel', hook);
    const { catalog } = server.exportCatalog();
    expect(catalog.capabilities['hook:job.beforeComplete']).toMatchObject({
      authorable: true,
      permissions: [],
      meaning: 'Rules here can only deny.',
      schemas: { input: 'hook.job.beforeComplete.input' },
    });
    expect(catalog.schemas['hook.job.beforeComplete.input']).toMatchObject({ type: 'object' });
    expect(catalog.capabilities['hook:job.beforeCancel']?.authorable).toBe(false);
    expect(catalog.diagnostics.filter((d) => d.capability.startsWith('hook:'))).toEqual([
      expect.objectContaining({
        code: 'catalog.not_opted_in',
        severity: 'info',
        capability: 'hook:job.beforeCancel',
      }),
    ]);
  });

  it('refuses access classes that do not fit the surface', () => {
    const base = {
      version: '1.0.0',
      description: 'Pages.',
      context: z.strictObject({ jobId: z.string().optional() }),
      authorize: () => true,
    };
    const accessClass = {
      description: 'Job records.',
      anchor: { entity: 'job', context: 'jobId' },
      operations: ['read'] as const,
      authorize: () => true,
    };
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ['record context', { recordContext: 'recordId' }, /recordContext recordId is not a property/],
      ['class name', { accessClasses: { JobAnchored: accessClass } }, /kebab-case/],
      [
        'anchor context',
        {
          accessClasses: {
            'job-anchored': { ...accessClass, anchor: { entity: 'job', context: 'x' } },
          },
        },
        /anchor.context x is not a property/,
      ],
      [
        'operation',
        { accessClasses: { 'job-anchored': { ...accessClass, operations: ['delete'] } } },
        /operations must list/,
      ],
      [
        'roles for an operation the class does not allow',
        { accessClasses: { 'job-anchored': { ...accessClass, roles: { update: ['admin'] } } } },
        /roles must map its operations/,
      ],
      [
        'authorize',
        { accessClasses: { 'job-anchored': { ...accessClass, authorize: undefined } } },
        /authorize must be a function/,
      ],
    ];
    for (const [, options, message] of cases) {
      const fresh = createEachformServer({
        appId: 'app_fieldservice',
        environment: 'development',
        runtime: { url: 'http://127.0.0.1:1', keyId: 'k', secret: '00'.repeat(32) },
        logger: captureLogger().logger,
      });
      const register = () => fresh.pageSurface('custom.page', { ...base, ...options });
      expect(register).toThrow(EachformConfigError);
      expect(register).toThrow(message);
    }
  });

  it('leaves unknown permissions and meaning out of the authorable surface, with fixes', () => {
    const { catalog } = server.exportCatalog();
    const codes = catalog.diagnostics.map((d) => `${d.capability} ${d.code}`);
    expect(catalog.capabilities['resource:jobs.get']?.authorable).toBe(false);
    expect(codes).toContain('resource:jobs.get catalog.permissions_unknown');
    expect(catalog.capabilities['resource:jobs.search']?.authorable).toBe(false);
    expect(codes).toContain('resource:jobs.search catalog.meaning_unknown');
    expect(catalog.capabilities['action:jobs.complete']?.authorable).toBe(false);
    // Opted in, but it does not say what it changes (ADR-0018).
    expect(codes).toContain('action:jobs.complete catalog.effect_unknown');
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

  it('keeps a name label beside the named id, and drops one elsewhere (ADR-0035)', () => {
    server.resource('users.list', {
      version: '1.0.0',
      description: 'People of the tenant.',
      input: z.strictObject({}),
      output: z.strictObject({
        items: z.array(z.strictObject({ id: z.string(), name: z.string() })),
        total: z.int(),
      }),
      permissions: ['jobs.read'],
      catalog: {
        authorable: true,
        meaning: 'Everyone a job can be assigned to.',
        relationships: [
          { type: 'names', field: '/items/id', entity: 'user', label: '/items/name' },
          { type: 'names', field: '/items/id', entity: 'person', label: '/total' },
          { type: 'names', field: '/items/id', entity: 'member', label: '/items/missing' },
        ],
      },
      authorize: () => true,
      resolve: () => ({ items: [], total: 0 }),
    });
    const { catalog } = server.exportCatalog();
    validateValue('capability-catalog', catalog);
    expect(catalog.capabilities['resource:users.list']?.relationships).toEqual([
      { type: 'names', field: '/items/id', entity: 'user', label: '/items/name' },
    ]);
    expect(catalog.storage?.fieldTypes).toEqual(
      expect.arrayContaining(['date', 'dateTime', 'longText', 'money', 'reference']),
    );
    // ADR-0037: Studio may author conditions and computed values for this SDK.
    expect(catalog.storage?.expressions).toEqual(['conditions', 'computed']);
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

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';

import { digestJson, parseDocument } from '@adaptive/protocol';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { AdaptiveConfigError } from './errors.ts';
import { jsonSchema } from './schema.ts';
import { createAdaptiveServer } from './server.ts';
import type { AdaptiveServer, AdaptiveServerOptions } from './server.ts';
import { COMPLETION_INPUT_SCHEMA, TEST_KEY_ID, TEST_SECRET_HEX, captureLogger } from './testing.ts';

const JOB_REF = {
  type: 'object',
  required: ['jobId'],
  additionalProperties: false,
  properties: { jobId: { type: 'string' } },
};
const JOB_VIEW = { type: 'object', required: ['id'], properties: { id: { type: 'string' } } };

function server(logger = captureLogger().logger): AdaptiveServer {
  return createAdaptiveServer({
    appId: 'app_fieldservice',
    environment: 'development',
    runtime: { url: 'http://127.0.0.1:7400', keyId: TEST_KEY_ID, secret: TEST_SECRET_HEX },
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    logger,
  });
}

type Registration = (adaptive: AdaptiveServer) => void;

const registrations: Record<string, Registration> = {
  resource: (adaptive) =>
    adaptive.resource('jobs.get', {
      version: '1.0.0',
      description: 'One job by id.',
      input: JOB_REF,
      output: JOB_VIEW,
      permissions: ['jobs.read'],
      authorize: () => true,
      resolve: () => ({ id: 'job_1' }),
    }),
  hook: (adaptive) => {
    adaptive.hook('job.beforeComplete', {
      version: '1.0.0',
      description: 'Before a job is completed.',
      input: COMPLETION_INPUT_SCHEMA,
      mode: 'guard',
      failurePolicy: 'deny',
      deadlineMs: 100,
    });
  },
  slot: (adaptive) =>
    adaptive.slot('job.details.sidebar', {
      version: '1.0.0',
      description: 'Sidebar of the job details page.',
      context: z.object({ jobId: z.string() }),
      permissions: ['jobs.read'],
    }),
  second: (adaptive) =>
    adaptive.resource('users.listSupervisors', {
      version: '2.1.0',
      description: 'Supervisors of the tenant.',
      input: { type: 'object' },
      output: { type: 'array', items: { type: 'string' } },
      authorize: () => true,
      resolve: () => [],
    }),
};

describe('contract export', () => {
  it('produces a valid canonical contract-bundle with a sha256 digest', () => {
    const adaptive = server();
    for (const register of Object.values(registrations)) register(adaptive);
    const contract = adaptive.exportContract();

    expect(contract.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(contract.digest).toBe(digestJson(contract.bundle));
    expect(parseDocument('contract-bundle', contract.canonicalJson)).toEqual(contract.bundle);
    expect(contract.bundle.resources['jobs.get']).toEqual({
      version: '1.0.0',
      description: 'One job by id.',
      input: 'resource.jobs.get.input',
      output: 'resource.jobs.get.output',
      permissions: ['jobs.read'],
    });
    expect(contract.bundle.hooks['job.beforeComplete']).toMatchObject({
      mode: 'guard',
      failurePolicy: 'deny',
      deadlineMs: 100,
      input: 'hook.job.beforeComplete.input',
    });
    expect(contract.bundle.slots['job.details.sidebar']).toMatchObject({
      context: 'slot.job.details.sidebar.context',
    });
    expect(contract.bundle.actions).toEqual({});
  });

  it('has the same digest regardless of registration order', () => {
    const orders = [
      ['resource', 'hook', 'slot', 'second'],
      ['second', 'slot', 'hook', 'resource'],
      ['hook', 'second', 'resource', 'slot'],
    ];
    const digests = orders.map((order) => {
      const adaptive = server();
      for (const name of order) registrations[name]?.(adaptive);
      return adaptive.exportContract().digest;
    });
    expect(new Set(digests).size).toBe(1);
  });

  it('changes the digest when a contract detail changes', () => {
    const a = server();
    registrations['resource']?.(a);
    const b = server();
    b.resource('jobs.get', {
      version: '1.0.1',
      description: 'One job by id.',
      input: JOB_REF,
      output: JOB_VIEW,
      permissions: ['jobs.read'],
      authorize: () => true,
      resolve: () => ({ id: 'job_1' }),
    });
    expect(a.exportContract().digest).not.toBe(b.exportContract().digest);
  });

  it('never exports secrets, runtime settings or implementations', () => {
    const adaptive = server();
    adaptive.resource('jobs.get', {
      version: '1.0.0',
      description: 'One job by id.',
      input: JOB_REF,
      output: JOB_VIEW,
      authorize: (args) => args.feature !== 'AUTHORIZE_IMPLEMENTATION',
      resolve: () => ({ id: 'RESOLVE_IMPLEMENTATION' }),
    });
    const text = adaptive.exportContract().canonicalJson;
    for (const leak of [
      TEST_SECRET_HEX,
      TEST_KEY_ID,
      '127.0.0.1',
      '7400',
      'IMPLEMENTATION',
      'runtime',
    ]) {
      expect(text).not.toContain(leak);
    }
  });

  it('keeps the secret out of util.inspect and JSON.stringify of the server', () => {
    const adaptive = server();
    expect(inspect(adaptive, { depth: 10, showHidden: true })).not.toContain(
      TEST_SECRET_HEX.slice(0, 16),
    );
    expect(JSON.stringify(adaptive)).not.toContain(TEST_SECRET_HEX.slice(0, 16));
  });

  it('writes contracts/<app>.contract.json for host scripts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'p1b-contract-'));
    try {
      const adaptive = server();
      registrations['resource']?.(adaptive);
      const pretty = join(dir, 'contracts', 'fieldservice.contract.json');
      const contract = await adaptive.writeContract(pretty);
      const text = await readFile(pretty, 'utf8');
      expect(text.endsWith('\n')).toBe(true);
      expect(digestJson(JSON.parse(text))).toBe(contract.digest);

      const canonical = join(dir, 'canonical.json');
      await adaptive.writeContract(canonical, { format: 'canonical' });
      expect(await readFile(canonical, 'utf8')).toBe(contract.canonicalJson);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('checks a committed contract file for drift, ignoring formatting', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dx1-contract-'));
    try {
      const adaptive = server();
      registrations['resource']?.(adaptive);
      const file = join(dir, 'app.contract.json');
      expect(await adaptive.checkContract(file)).toMatchObject({
        upToDate: false,
        problem: 'missing',
      });
      const { digest } = await adaptive.writeContract(file);
      expect(await adaptive.checkContract(file)).toEqual({ upToDate: true, digest });
      // Reformatted (another indentation, other member order): still up to date.
      const reordered = JSON.stringify(JSON.parse(await readFile(file, 'utf8')), null, 4);
      await writeFile(file, reordered);
      expect((await adaptive.checkContract(file)).upToDate).toBe(true);
      // A registration change is drift.
      registrations['hook']?.(adaptive);
      expect(await adaptive.checkContract(file)).toMatchObject({
        upToDate: false,
        problem: 'different',
      });
      await writeFile(file, '{ not json');
      expect((await adaptive.checkContract(file)).problem).toBe('unreadable');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('records Zod warnings in the export and logs them', () => {
    const capture = captureLogger();
    const adaptive = server(capture.logger);
    adaptive.slot('job.details.sidebar', {
      version: '1.0.0',
      description: 'Sidebar.',
      context: z.object({ jobId: z.string().refine((value) => value.startsWith('job_')) }),
    });
    const { warnings } = adaptive.exportContract();
    expect(warnings).toEqual([
      expect.objectContaining({
        kind: 'slot',
        name: 'job.details.sidebar',
        field: 'context',
        code: 'refinement',
        path: '/properties/jobId',
      }),
    ]);
    expect(
      capture.events.filter((event) => event.event === 'adaptive.schema.warning'),
    ).toHaveLength(1);
  });
});

describe('registration', () => {
  const base = {
    appId: 'app_1',
    environment: 'development',
    runtime: { url: 'http://127.0.0.1:7400', keyId: 'k1', secret: TEST_SECRET_HEX },
  };
  it.each<[string, AdaptiveServerOptions]>([
    ['app id', { ...base, appId: 'bad app id' }],
    ['environment', { ...base, environment: 'Production' }],
    ['runtime scheme', { ...base, runtime: { ...base.runtime, url: 'ftp://runtime' } }],
    ['runtime path', { ...base, runtime: { ...base.runtime, url: 'http://runtime:7400/prefix' } }],
    [
      'runtime credentials',
      { ...base, runtime: { ...base.runtime, url: 'http://u:p@runtime:7400' } },
    ],
    ['key id', { ...base, runtime: { ...base.runtime, keyId: 'Key_1' } }],
    ['short secret', { ...base, runtime: { ...base.runtime, secret: 'abcd' } }],
    ['permission name', { ...base, permissions: { 'Jobs.Read': { description: 'x' } } }],
  ])('rejects an invalid %s at creation without echoing the secret', (_name, options) => {
    let error: unknown;
    try {
      createAdaptiveServer(options);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AdaptiveConfigError);
    expect(String(error)).not.toContain(TEST_SECRET_HEX);
  });

  it('allows a server without runtime for contract-only scripts', () => {
    const adaptive = createAdaptiveServer({ appId: 'app_1', environment: 'development' });
    expect(adaptive.exportContract().bundle.appId).toBe('app_1');
  });

  it('rejects duplicates, bad names, versions, descriptions and undeclared permissions', () => {
    const adaptive = server();
    registrations['resource']?.(adaptive);
    expect(() => registrations['resource']?.(adaptive)).toThrow(/already registered/);

    const resource =
      (name: string, overrides: Record<string, unknown> = {}) =>
      () =>
        adaptive.resource(name, {
          version: '1.0.0',
          description: 'x',
          input: JOB_REF,
          output: JOB_VIEW,
          authorize: () => true,
          resolve: () => ({}),
          ...overrides,
        });
    expect(resource('Jobs.get')).toThrow(AdaptiveConfigError);
    expect(resource('jobs')).toThrow(AdaptiveConfigError);
    expect(resource('jobs.list', { version: 'v1' })).toThrow(AdaptiveConfigError);
    expect(resource('jobs.list', { description: '' })).toThrow(AdaptiveConfigError);
    expect(resource('jobs.list', { description: 'hidden ‮ text' })).toThrow(AdaptiveConfigError);
    expect(resource('jobs.list', { permissions: ['jobs.write'] })).toThrow(/undeclared permission/);
    expect(resource('jobs.list', { input: { $ref: 'https://evil.example/s.json' } })).toThrow(
      /local references/,
    );
    expect(resource('jobs.list', { resolve: 'not a function' })).toThrow(/must be functions/);

    // Failed registrations leave nothing behind.
    expect(Object.keys(adaptive.exportContract().bundle.resources)).toEqual(['jobs.get']);
  });

  it('accepts only pure guards that fail closed with a deadline of 1-100 ms', () => {
    const adaptive = server();
    // Overrides go through JSON.parse (type any), as an untyped JavaScript caller would.
    const hook = (overrides: Record<string, unknown>) => () =>
      adaptive.hook('job.beforeComplete', {
        version: '1.0.0',
        description: 'x',
        input: COMPLETION_INPUT_SCHEMA,
        mode: 'guard',
        failurePolicy: 'deny',
        deadlineMs: 100,
        ...JSON.parse(JSON.stringify(overrides)),
      });
    expect(hook({ deadlineMs: 101 })).toThrow(/deadlineMs/);
    expect(hook({ deadlineMs: 0 })).toThrow(/deadlineMs/);
    expect(hook({ deadlineMs: 50.5 })).toThrow(/deadlineMs/);
    expect(hook({ mode: 'transform' })).toThrow(/mode/);
    expect(hook({ failurePolicy: 'allow' })).toThrow(/failurePolicy/);
    expect(hook({})).not.toThrow();
  });

  it('turns Zod warnings into errors with strictSchemas', () => {
    const adaptive = createAdaptiveServer({
      appId: 'app_1',
      environment: 'development',
      strictSchemas: true,
      logger: captureLogger().logger,
    });
    expect(() =>
      adaptive.slot('job.details.sidebar', {
        version: '1.0.0',
        description: 'x',
        context: z.object({ at: z.date() }),
      }),
    ).toThrow(/non_json_type/);
  });

  it('registers components from options', () => {
    const adaptive = createAdaptiveServer({
      appId: 'app_1',
      environment: 'development',
      components: {
        keyValue: {
          version: '1.0.0',
          description: 'Label/value list.',
          props: jsonSchema<{ items: unknown[] }>({ type: 'object' }),
        },
      },
    });
    expect(adaptive.exportContract().bundle.components).toEqual({
      keyValue: {
        version: '1.0.0',
        description: 'Label/value list.',
        props: 'component.keyValue.props',
      },
    });
  });
});

// F2: resolvers get the host's own actor/session object from `resolveContext` (never sent to the
// runtime). F12: `authorize` can hand what it loaded to `resolve` through an unforgeable grant.
import type { ResolvedPanel } from '@eachform/protocol';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';

import { authorized } from './authorized.ts';
import { startFakeRuntime } from './fake-runtime.ts';
import type { FakeRuntime } from './fake-runtime.ts';
import { jsonSchema } from './schema.ts';
import { createEachformServer } from './server.ts';
import type { EachformServer } from './server.ts';
import { TENANT_A, captureLogger } from './testing.ts';
import type { CapturingLogger } from './testing.ts';

/** The host's own user object, with something that must never leave the process. */
interface HostUser {
  readonly userId: string;
  readonly orgId: string;
  readonly sessionSecret: string;
}

const HOST_USER: HostUser = {
  userId: 'user_1',
  orgId: 'org_a',
  sessionSecret: 'SESSION_SECRET_77',
};
const ORIGIN = 'https://app.example';
const JobRef = jsonSchema<{ jobId: string }>({
  type: 'object',
  required: ['jobId'],
  properties: { jobId: { type: 'string' } },
});
const JobView = jsonSchema<{ id: string; title: string }>({
  type: 'object',
  required: ['id', 'title'],
  additionalProperties: false,
  properties: { id: { type: 'string' }, title: { type: 'string' } },
});

const PANEL: ResolvedPanel = {
  feature: 'job-info',
  panelId: 'main',
  tree: {
    protocol: 1,
    data: { job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } } },
    root: { type: 'text', value: { bind: 'data.job.title' } },
  },
  data: { job: { resource: 'jobs.get', input: { jobId: 'job_1' } } },
};

let runtime: FakeRuntime;
let capture: CapturingLogger;
let eachform: EachformServer<HostUser>;

beforeEach(async () => {
  runtime = await startFakeRuntime();
  runtime.panels = () => [PANEL];
  capture = captureLogger();
  eachform = createEachformServer({
    appId: 'app_1',
    environment: 'development',
    runtime: runtime.config,
    logger: capture.logger,
    // The trusted context plus the host's own object.
    resolveContext: () => ({ ...TENANT_A, host: HOST_USER }),
    slotRoute: { allowedOrigins: [ORIGIN] },
    permissions: { 'jobs.read': { description: 'Read jobs.' } },
  });
});

afterEach(async () => {
  await runtime.close();
});

function registerSlot(): void {
  eachform.slot('job.details.sidebar', {
    version: '1.0.0',
    description: 'Sidebar.',
    context: JobRef,
    permissions: ['jobs.read'],
    resources: ['jobs.get'],
  });
}

async function panels(): Promise<unknown> {
  const response = await eachform.handleSlotRequest(
    new Request(`${ORIGIN}/api/eachform/slots`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-adaptive-request': '1', origin: ORIGIN },
      body: JSON.stringify({ slot: 'job.details.sidebar', slotContext: { jobId: 'job_1' } }),
    }),
  );
  expect(response.status).toBe(200);
  const body: { panels: unknown[] } = JSON.parse(await response.text());
  return body.panels;
}

describe('host object in resolvers (F2)', () => {
  it('passes the object resolveContext returned as `host`, typed, and never sends it', async () => {
    const seen: unknown[] = [];
    eachform.resource('jobs.get', {
      version: '1.0.0',
      description: 'One job.',
      input: JobRef,
      output: JobView,
      permissions: ['jobs.read'],
      authorize: ({ host, context }) => {
        expectTypeOf(host).toEqualTypeOf<HostUser>();
        seen.push(host, context);
        return host.orgId === 'org_a';
      },
      resolve: ({ host, input }) => ({ id: input.jobId, title: `for ${host.userId}` }),
    });
    registerSlot();
    expect(await panels()).toMatchObject([{ data: { job: { id: 'job_1', title: 'for user_1' } } }]);
    expect(seen[0]).toBe(HOST_USER);
    // `context` is the trusted part only.
    expect(seen[1]).toEqual(TENANT_A);
    // Nothing of the host object reached the runtime or the logs.
    for (const request of runtime.requests) {
      expect(request.body.toString('utf8')).not.toContain('SESSION_SECRET_77');
      expect(request.body.toString('utf8')).not.toContain('org_a');
    }
    expect(capture.text()).not.toContain('SESSION_SECRET_77');
    expect(runtime.slotCalls[0]?.context).toEqual({
      appId: 'app_1',
      environment: 'development',
      tenantId: 'tenant-a',
      actor: { id: 'user_1', roles: ['technician'] },
      traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  });

  it('infers the host type from resolveContext', () => {
    const inferred = createEachformServer({
      appId: 'app_1',
      environment: 'development',
      resolveContext: () => ({ ...TENANT_A, host: { plan: 'gold' as const } }),
      logger: capture.logger,
    });
    expectTypeOf(inferred).toEqualTypeOf<EachformServer<{ plan: 'gold' }>>();
  });
});

describe('one load shared by authorize and resolve (F12)', () => {
  it('hands the value authorize granted to resolve, loading once', async () => {
    let loads = 0;
    const load = (jobId: string) => {
      loads += 1;
      return { id: jobId, title: 'Roof install', orgId: 'org_a' };
    };
    eachform.resource('jobs.get', {
      version: '1.0.0',
      description: 'One job.',
      input: JobRef,
      output: JobView,
      permissions: ['jobs.read'],
      authorize: ({ host, input }) => {
        const job = load(input.jobId);
        return job.orgId === host.orgId ? authorized(job) : false;
      },
      resolve: ({ authorized: job }) => {
        expectTypeOf(job).toEqualTypeOf<{ id: string; title: string; orgId: string }>();
        return { id: job.id, title: job.title };
      },
    });
    registerSlot();
    expect(await panels()).toMatchObject([{ data: { job: { title: 'Roof install' } } }]);
    expect(loads).toBe(1);
  });

  it.each([
    ['false', false],
    ['the record itself (truthy, but not a grant)', { id: 'job_1', title: 'x' }],
    ['a look-alike { value } object', { value: { id: 'job_1', title: 'x' } }],
    ['1', 1],
    ['null', null],
  ])('drops the panel without calling resolve when authorize returns %s', async (_label, value) => {
    let resolved = false;
    eachform.resource('jobs.get', {
      version: '1.0.0',
      description: 'One job.',
      input: JobRef,
      output: JobView,
      permissions: ['jobs.read'],
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately wrong values
      authorize: () => value as boolean,
      resolve: () => {
        resolved = true;
        return { id: 'job_1', title: 'x' };
      },
    });
    registerSlot();
    expect(await panels()).toEqual([]);
    expect(resolved).toBe(false);
    expect(
      capture.events.find((e) => e.event === 'eachform.slot.panel_dropped')?.fields,
    ).toMatchObject({
      reason: 'unauthorized',
    });
  });

  it('drops the panel as not found when resolve returns null', async () => {
    eachform.resource('jobs.get', {
      version: '1.0.0',
      description: 'One job.',
      input: JobRef,
      output: JobView,
      permissions: ['jobs.read'],
      authorize: () => true,
      resolve: () => null,
    });
    registerSlot();
    expect(await panels()).toEqual([]);
    expect(
      capture.events.find((e) => e.event === 'eachform.slot.panel_dropped')?.fields,
    ).toMatchObject({
      reason: 'not_found',
    });
  });
});

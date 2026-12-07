import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { z } from 'zod';

import { DEFAULT_RUNTIME_TIMEOUT_MS } from './browser-route.ts';
import type { TrustedContext } from './context.ts';
import { EachformConfigError } from './errors.ts';
import type { ResourceCallArgs } from './registry.ts';
import { createEachformServer } from './server.ts';
import type { EachformServer, EachformServerOptions } from './server.ts';
import { CSRF_HEADER } from './slot-handler.ts';
import type { SlotRouteOptions } from './slot-handler.ts';
import { deadlines, deferred } from './test-clock.ts';
import {
  TENANT_A,
  TEST_KEY_ID,
  TEST_SECRET,
  TEST_SECRET_HEX,
  captureLogger,
  startFakeRuntime,
  verifySignature,
} from './testing.ts';
import type { CapturingLogger, FakeResponse, FakeRuntime, RecordedRequest } from './testing.ts';

const ORIGIN = 'http://app.test';
const ROUTE = `${ORIGIN}/api/eachform/slots`;
const CATALOG = {
  'jobs.read': { description: 'Read jobs' },
  'customers.export': { description: 'Export every customer record' },
};

const TREE = {
  protocol: 1,
  data: { job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } } },
  root: {
    type: 'stack',
    children: [
      { type: 'text', value: 'Installation compliance', tone: 'strong' },
      {
        type: 'when',
        test: { gt: [{ bind: 'data.job.valueCents' }, 500000] },
        // oxlint-disable-next-line unicorn/no-thenable -- a UI tree `when` node, not a thenable
        then: { type: 'alert', tone: 'warning', body: 'Over $5,000: evidence required' },
      },
      { type: 'keyValue', items: [{ label: 'Status', value: { bind: 'data.job.status' } }] },
    ],
  },
};

interface SentSlotRequest {
  slot: string;
  slotVersion: string;
  context: { tenantId: string; actor: { id: string; roles: string[] }; traceId: string };
  slotContext: Record<string, unknown>;
}

function slotRequestOf(request: RecordedRequest): SentSlotRequest {
  const sent: SentSlotRequest = JSON.parse(request.body.toString('utf8'));
  return sent;
}

function panel(feature: string, overrides: Record<string, unknown> = {}) {
  return {
    feature,
    panelId: 'inspection-panel',
    tree: TREE,
    data: { job: { resource: 'jobs.get', input: { jobId: 'job_123' } } },
    ...overrides,
  };
}

function resolution(panels: unknown[], extra: Record<string, unknown> = {}) {
  return (request: RecordedRequest): FakeResponse => ({
    body: { generation: 3, traceId: slotRequestOf(request).context.traceId, panels, ...extra },
  });
}

let runtime: FakeRuntime;
let capture: CapturingLogger;
let eachform: EachformServer;
type AuthorizeFn = (args: ResourceCallArgs<{ jobId: string }>) => boolean | Promise<boolean>;
type ResolveFn = (args: ResourceCallArgs<{ jobId: string }>) => unknown;
let authorize: Mock<AuthorizeFn>;
let resolve: Mock<ResolveFn>;
let session: TrustedContext | null;

function build(options: Partial<EachformServerOptions> = {}): EachformServer {
  const server = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    runtime: { url: runtime.url, keyId: TEST_KEY_ID, secret: TEST_SECRET_HEX },
    resolveContext: () => session,
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    logger: capture.logger,
    ...options,
    slotRoute: options.slotRoute ?? { allowedOrigins: [ORIGIN] },
  });
  server.resource('jobs.get', {
    version: '1.0.0',
    description: 'One job by id.',
    input: z.strictObject({ jobId: z.string() }),
    output: z.strictObject({ id: z.string(), valueCents: z.int(), status: z.string() }),
    permissions: ['jobs.read'],
    authorize: (args) => authorize(args),
    resolve: (args) => resolve(args),
  });
  server.slot('job.details.sidebar', {
    version: '1.0.0',
    description: 'Sidebar of the job details page.',
    context: z.strictObject({ jobId: z.string().max(64) }),
    permissions: ['jobs.read'],
    resources: ['jobs.get'],
  });
  return server;
}

beforeEach(async () => {
  capture = captureLogger();
  session = TENANT_A;
  authorize = vi.fn<AuthorizeFn>(() => true);
  resolve = vi.fn<ResolveFn>(({ input }) => ({
    id: input.jobId,
    valueCents: 600_000,
    status: 'in_progress',
  }));
  runtime = await startFakeRuntime(resolution([panel('installation-compliance')]));
  eachform = build();
});

afterEach(async () => {
  await runtime.close();
});

function post(
  body: unknown,
  headers: Record<string, string> = {},
  init: RequestInit = {},
): Request {
  return new Request(ROUTE, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [CSRF_HEADER]: '1',
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...init,
  });
}

const VALID_BODY = { slot: 'job.details.sidebar', slotContext: { jobId: 'job_123' } };

interface RouteBody {
  panels?: { feature: string }[];
  error?: string;
  diagnosticId?: string;
}

async function call(
  request: Request,
): Promise<{ status: number; body: RouteBody; text: string; headers: Headers }> {
  const response = await eachform.handleSlotRequest(request);
  const text = await response.text();
  const body: RouteBody = JSON.parse(text);
  return { status: response.status, body, text, headers: response.headers };
}

describe('handleSlotRequest: happy path', () => {
  it('resolves panels with host data and safe headers', async () => {
    const result = await call(post(VALID_BODY));
    expect(result.status).toBe(200);
    expect(result.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect(result.headers.get('x-content-type-options')).toBe('nosniff');
    expect(result.body).toEqual({
      panels: [
        {
          feature: 'installation-compliance',
          panelId: 'inspection-panel',
          diagnosticId: expect.stringMatching(/^[0-9a-f]{32}$/) as unknown,
          tree: TREE,
          data: { job: { id: 'job_123', valueCents: 600_000, status: 'in_progress' } },
        },
      ],
    });
  });

  it('sends a signed resolve-slot request whose context comes from resolveContext', async () => {
    session = { tenantId: 'tenant-b', actor: { id: 'user_7', roles: ['dispatcher'] } };
    await call(post({ ...VALID_BODY, slotContext: { jobId: 'job_9' } }));
    const [request] = runtime.requests;
    if (!request) throw new Error('no request');
    expect(request.path).toBe('/v1/resolve-slot');
    expect(verifySignature(request, { [TEST_KEY_ID]: TEST_SECRET })).toBe(true);
    expect(slotRequestOf(request)).toMatchObject({
      protocol: 1,
      slot: 'job.details.sidebar',
      slotVersion: '1.0.0',
      context: {
        appId: 'app_fieldservice',
        environment: 'development',
        tenantId: 'tenant-b',
        actor: { id: 'user_7', roles: ['dispatcher'] },
      },
      slotContext: { jobId: 'job_9' },
    });
    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-b',
        actor: session.actor,
        feature: 'installation-compliance',
        slot: 'job.details.sidebar',
      }),
    );
  });

  it('never takes tenant or actor from the body', async () => {
    const result = await call(
      post({ ...VALID_BODY, tenantId: 'tenant-b', actor: { id: 'admin', roles: ['admin'] } }),
    );
    expect(result.status).toBe(400);
    expect(runtime.requests).toHaveLength(0);

    const smuggled = await call(
      post({ slot: 'job.details.sidebar', slotContext: { jobId: 'job_1', tenantId: 'tenant-b' } }),
    );
    expect(smuggled.status).toBe(400);
    expect(runtime.requests).toHaveLength(0);
  });

  it('returns no panels when nothing is installed', async () => {
    runtime.handler = resolution([]);
    expect((await call(post(VALID_BODY))).body).toEqual({ panels: [] });
  });
});

describe('handleSlotRequest: panels are dropped, never the page', () => {
  it('drops a panel the actor may not read and logs its diagnosticId', async () => {
    authorize.mockReturnValue(false);
    const result = await call(post(VALID_BODY));
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ panels: [] });
    expect(resolve).not.toHaveBeenCalled();
    const dropped = capture.events.find((event) => event.event === 'eachform.slot.panel_dropped');
    expect(dropped?.fields).toMatchObject({
      reason: 'unauthorized',
      resource: 'jobs.get',
      feature: 'installation-compliance',
    });
    expect(dropped?.fields['diagnosticId']).toMatch(/^[0-9a-f]{32}$/);
  });

  it('requires authorize to return exactly true', async () => {
    authorize.mockReturnValue(JSON.parse('"yes"'));
    expect((await call(post(VALID_BODY))).body).toEqual({ panels: [] });
    authorize.mockResolvedValue(true);
    expect((await call(post(VALID_BODY))).body.panels).toHaveLength(1);
  });

  const drops: [string, () => void, string][] = [
    [
      'authorize throws',
      () =>
        authorize.mockImplementation(() => {
          throw new Error('db down');
        }),
      'authorize_failed',
    ],
    [
      'resolve throws',
      () => resolve.mockRejectedValue(new Error('SENSITIVE_DB_ERROR')),
      'resolve_failed',
    ],
    [
      'output fails the schema',
      () => resolve.mockReturnValue({ id: 'job_123', valueCents: 'lots', status: 'x' }),
      'invalid_resource_output',
    ],
    [
      'output has extra fields',
      () => resolve.mockReturnValue({ id: 'job_123', valueCents: 1, status: 'x', ssn: '123' }),
      'invalid_resource_output',
    ],
    [
      'output is not JSON',
      () => resolve.mockReturnValue({ id: 'job_123', valueCents: 1, status: new Date(0) }),
      'invalid_resource_output',
    ],
    [
      'output has a lone surrogate',
      () => resolve.mockReturnValue({ id: 'job_\ud800', valueCents: 1, status: 'x' }),
      'invalid_resource_output',
    ],
    [
      'the panel names an unregistered resource',
      () => {
        runtime.handler = resolution([
          panel('f-one', {
            tree: { ...TREE, data: { job: { resource: 'payroll.export', input: {} } } },
            data: { job: { resource: 'payroll.export', input: {} } },
          }),
        ]);
      },
      'resource_not_allowed_in_slot',
    ],
    [
      'the resource output is not an object',
      () => resolve.mockReturnValue(['job_123']),
      'invalid_resource_output',
    ],
    [
      'the resource input fails its schema',
      () => {
        runtime.handler = resolution([
          panel('f-one', { data: { job: { resource: 'jobs.get', input: { id: 1 } } } }),
        ]);
      },
      'invalid_resource_input',
    ],
  ];
  for (const [name, arrange, reason] of drops) {
    it(`drops the panel when ${name}`, async () => {
      arrange();
      const result = await call(post(VALID_BODY));
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ panels: [] });
      expect(result.text).not.toContain('SENSITIVE_DB_ERROR');
      expect(capture.text()).not.toContain('SENSITIVE_DB_ERROR');
      const dropped = capture.events.find((event) => event.event === 'eachform.slot.panel_dropped');
      expect(dropped?.fields['reason']).toBe(reason);
    });
  }

  it('drops the whole panel when one of its resources fails (never partial data)', async () => {
    runtime.handler = resolution([
      panel('f-one', {
        tree: { ...TREE, data: { ...TREE.data, other: { resource: 'jobs.get', input: {} } } },
        data: {
          job: { resource: 'jobs.get', input: { jobId: 'job_1' } },
          other: { resource: 'jobs.get', input: { jobId: 'job_forbidden' } },
        },
      }),
    ]);
    authorize.mockImplementation(({ input }) => input.jobId !== 'job_forbidden');
    expect((await call(post(VALID_BODY))).body).toEqual({ panels: [] });
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  it('does not call any host code for a panel with an unregistered resource', async () => {
    runtime.handler = resolution([
      panel('f-one', {
        tree: { ...TREE, data: { ...TREE.data, pay: { resource: 'payroll.export', input: {} } } },
        data: {
          job: { resource: 'jobs.get', input: { jobId: 'job_1' } },
          pay: { resource: 'payroll.export', input: {} },
        },
      }),
    ]);
    expect((await call(post(VALID_BODY))).body).toEqual({ panels: [] });
    expect(authorize).not.toHaveBeenCalled();
  });

  it('keeps good panels when another panel is dropped', async () => {
    runtime.handler = resolution([
      panel('good-feature'),
      panel('bad-feature', {
        tree: { ...TREE, data: { job: { resource: 'payroll.export', input: {} } } },
        data: { job: { resource: 'payroll.export', input: {} } },
      }),
    ]);
    const result = await call(post(VALID_BODY));
    expect(result.body.panels?.map((p) => p.feature)).toEqual(['good-feature']);
  });

  it('never runs a registered resource the slot does not allow', async () => {
    const exportCustomers = vi.fn<() => unknown>(() => ({ csv: 'x' }));
    eachform = build({ permissions: CATALOG });
    eachform.resource('customers.export', {
      version: '1.0.0',
      description: 'Customer export.',
      input: z.strictObject({}),
      output: z.strictObject({ csv: z.string() }),
      permissions: ['customers.export'],
      authorize: () => true,
      resolve: exportCustomers,
    });
    runtime.handler = resolution([
      panel('good-feature'),
      panel('rogue-feature', {
        tree: { ...TREE, data: { job: { resource: 'customers.export', input: {} } } },
        data: { job: { resource: 'customers.export', input: {} } },
      }),
    ]);
    const result = await call(post(VALID_BODY));
    expect(result.body.panels?.map((p) => p.feature)).toEqual(['good-feature']);
    expect(exportCustomers).not.toHaveBeenCalled();
    const dropped = capture.events.find((event) => event.event === 'eachform.slot.panel_dropped');
    expect(dropped?.fields).toMatchObject({
      reason: 'resource_not_allowed_in_slot',
      resource: 'customers.export',
      feature: 'rogue-feature',
    });
  });

  it('serves only data-free panels in a slot that allows no resources', async () => {
    eachform = createEachformServer({
      appId: 'app_fieldservice',
      environment: 'development',
      runtime: { url: runtime.url, keyId: TEST_KEY_ID, secret: TEST_SECRET_HEX },
      resolveContext: () => session,
      permissions: { 'jobs.read': { description: 'Read jobs' } },
      logger: capture.logger,
      slotRoute: { allowedOrigins: [ORIGIN] },
    });
    eachform.resource('jobs.get', {
      version: '1.0.0',
      description: 'One job by id.',
      input: z.strictObject({ jobId: z.string() }),
      output: z.strictObject({ id: z.string() }),
      permissions: ['jobs.read'],
      authorize: (args) => authorize(args),
      resolve: (args) => resolve(args),
    });
    eachform.slot('job.details.sidebar', {
      version: '1.0.0',
      description: 'Sidebar of the job details page.',
      context: z.strictObject({ jobId: z.string().max(64) }),
      permissions: ['jobs.read'],
    });
    runtime.handler = resolution([panel('with-data'), bare({ type: 'text', value: 'static' })]);
    const result = await call(post(VALID_BODY));
    expect(result.body.panels?.map((p) => p.feature)).toEqual(['f-one']);
    expect(authorize).not.toHaveBeenCalled();
  });

  it('drops a panel whose resource exceeds its deadline', async () => {
    eachform = build({ slotRoute: { allowedOrigins: [ORIGIN], resourceTimeoutMs: 30 } });
    let aborted = false;
    // The resource answers only after its 30 ms deadline has passed on the manual clock.
    const reached = deferred();
    const answer = deferred<{ id: string; valueCents: number; status: string }>();
    resolve.mockImplementation(({ signal }) => {
      signal.addEventListener('abort', () => {
        aborted = true;
      });
      reached.resolve();
      return answer.promise;
    });
    const result = call(post(VALID_BODY));
    await reached.promise;
    deadlines().advance(30);
    expect((await result).body).toEqual({ panels: [] });
    answer.resolve({ id: 'job_123', valueCents: 1, status: 'x' });
    expect(aborted).toBe(true);
    expect(
      capture.events.find((event) => event.event === 'eachform.slot.panel_dropped')?.fields[
        'reason'
      ],
    ).toBe('resource_timeout');
  });
});

function allowlistRegistry(): EachformServer {
  const server = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    permissions: CATALOG,
    logger: capture.logger,
  });
  server.resource('customers.export', {
    version: '1.0.0',
    description: 'Customer export.',
    input: z.strictObject({}),
    output: z.strictObject({ csv: z.string() }),
    permissions: ['customers.export'],
    authorize: () => true,
    resolve: () => ({ csv: '' }),
  });
  return server;
}
const allowlistSlot = (resources: unknown, permissions: string[]) => ({
  version: '1.0.0',
  description: 'Sidebar.',
  context: z.strictObject({}),
  permissions,
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately invalid input
  resources: resources as readonly string[],
});

/** A panel reading `keys` data keys, each one `jobs.get` call. */
function wide(feature: string, keys: number) {
  const data = Object.fromEntries(
    Array.from({ length: keys }, (_, i) => [`k${i}`, { resource: 'jobs.get', input: {} }]),
  );
  const calls = Object.fromEntries(
    Array.from({ length: keys }, (_, i) => [
      `k${i}`,
      { resource: 'jobs.get', input: { jobId: `job_${i}` } },
    ]),
  );
  return panel(feature, {
    tree: { protocol: 1, data, root: { type: 'text', value: 'x' } },
    data: calls,
  });
}

/** Makes `resolve` slow and records the most calls in flight at once. */
function track(delayMs = 20): { peak: () => number } {
  let active = 0;
  let peak = 0;
  resolve.mockImplementation(async ({ input }) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((done) => setTimeout(done, delayMs));
    active -= 1;
    return { id: input.jobId, valueCents: 1, status: 'x' };
  });
  return { peak: () => peak };
}

describe('handleSlotRequest: bounded resource fan-out', () => {
  it('runs at most 8 resource calls at once by default', async () => {
    const { peak } = track();
    runtime.handler = resolution([wide('f-a', 8), wide('f-b', 8)]);
    const result = await call(post(VALID_BODY));
    expect(result.body.panels).toHaveLength(2);
    expect(resolve).toHaveBeenCalledTimes(16);
    expect(peak()).toBe(8);
  });

  it('honours maxConcurrentResourceCalls', async () => {
    eachform = build({ slotRoute: { allowedOrigins: [ORIGIN], maxConcurrentResourceCalls: 2 } });
    const { peak } = track();
    runtime.handler = resolution([wide('f-a', 3), wide('f-b', 3)]);
    expect((await call(post(VALID_BODY))).body.panels).toHaveLength(2);
    expect(peak()).toBe(2);
  });

  it('caps the calls per request at 32 by default, admitting whole panels in order', async () => {
    track(1);
    runtime.handler = resolution(Array.from({ length: 5 }, (_, i) => wide(`f-${i}`, 8)));
    const result = await call(post(VALID_BODY));
    expect(result.body.panels?.map((p) => p.feature)).toEqual(['f-0', 'f-1', 'f-2', 'f-3']);
    expect(resolve).toHaveBeenCalledTimes(32);
    const dropped = capture.events.find((event) => event.event === 'eachform.slot.panel_dropped');
    expect(dropped?.fields).toMatchObject({ feature: 'f-4', reason: 'resource_budget_exceeded' });
  });

  it('honours maxResourceCallsPerRequest and still serves a later panel that fits', async () => {
    eachform = build({ slotRoute: { allowedOrigins: [ORIGIN], maxResourceCallsPerRequest: 3 } });
    track(1);
    runtime.handler = resolution([wide('f-a', 2), wide('f-b', 2), wide('f-c', 1)]);
    const result = await call(post(VALID_BODY));
    expect(result.body.panels?.map((p) => p.feature)).toEqual(['f-a', 'f-c']);
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it('skips the queued calls of a panel that is already dropped', async () => {
    eachform = build({ slotRoute: { allowedOrigins: [ORIGIN], maxConcurrentResourceCalls: 1 } });
    authorize.mockReturnValue(false);
    runtime.handler = resolution([wide('f-a', 4)]);
    expect((await call(post(VALID_BODY))).body).toEqual({ panels: [] });
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it.each<[string, SlotRouteOptions]>([
    ['0 concurrent calls', { maxConcurrentResourceCalls: 0 }],
    ['65 concurrent calls', { maxConcurrentResourceCalls: 65 }],
    ['1.5 concurrent calls', { maxConcurrentResourceCalls: 1.5 }],
    ['0 calls per request', { maxResourceCallsPerRequest: 0 }],
    ['129 calls per request', { maxResourceCallsPerRequest: 129 }],
  ])('refuses %s at construction', (_name, slotRoute) => {
    expect(() =>
      createEachformServer({ appId: 'app_1', environment: 'development', slotRoute }),
    ).toThrow(EachformConfigError);
  });
});

describe('slot resource allowlist registration', () => {
  const BOTH = ['jobs.read', 'customers.export'];
  it.each<[string, unknown, string[], RegExp]>([
    ['an unregistered resource', ['jobs.get'], BOTH, /jobs\.get is not registered/],
    ['a duplicate', ['customers.export', 'customers.export'], BOTH, /listed twice/],
    ['a string instead of an array', 'customers.export', BOTH, /must be an array/],
    ['a non-string name', [1], BOTH, /must be an array/],
  ])('refuses %s', (_name, resources, permissions, message) => {
    expect(() =>
      allowlistRegistry().slot('job.details.sidebar', allowlistSlot(resources, permissions)),
    ).toThrow(message);
  });

  it('accepts a resource whose permissions the slot requires, and keeps it out of the contract', () => {
    const server = allowlistRegistry();
    server.slot('job.details.sidebar', allowlistSlot(['customers.export'], ['customers.export']));
    const exported = JSON.stringify(server.exportContract().bundle.slots);
    expect(exported).not.toContain('resources');
  });

  it('accepts a resource needing permissions the slot does not list (granted per resource)', () => {
    const server = allowlistRegistry();
    server.slot('job.details.sidebar', allowlistSlot(['customers.export'], []));
    expect(server.exportContract().bundle.slots['job.details.sidebar']?.permissions).toEqual([]);
  });
});

describe('handleSlotRequest: CSRF and same-origin', () => {
  const rejected: [string, Request, number][] = [
    ['GET', new Request(ROUTE, { method: 'GET', headers: { [CSRF_HEADER]: '1' } }), 405],
    ['a missing CSRF header', post(VALID_BODY, { [CSRF_HEADER]: '' }), 403],
    ['a wrong CSRF header value', post(VALID_BODY, { [CSRF_HEADER]: 'true' }), 403],
    ['Sec-Fetch-Site cross-site', post(VALID_BODY, { 'sec-fetch-site': 'cross-site' }), 403],
    ['Sec-Fetch-Site same-site', post(VALID_BODY, { 'sec-fetch-site': 'same-site' }), 403],
    ['Sec-Fetch-Site none', post(VALID_BODY, { 'sec-fetch-site': 'none' }), 403],
    ['a foreign Origin', post(VALID_BODY, { origin: 'https://evil.test' }), 403],
    ['Origin null', post(VALID_BODY, { origin: 'null' }), 403],
    ['a scheme-mismatched Origin', post(VALID_BODY, { origin: 'https://app.test' }), 403],
  ];
  for (const [name, request, status] of rejected) {
    it(`rejects ${name} with ${status} before any host or runtime call`, async () => {
      const resolveContext = vi.fn<() => TrustedContext | null>(() => session);
      eachform = build({ resolveContext });
      const result = await call(request);
      expect(result.status).toBe(status);
      expect(Object.keys(result.body)).toEqual(['error']);
      expect(resolveContext).not.toHaveBeenCalled();
      expect(runtime.requests).toHaveLength(0);
    });
  }

  it('sets Allow: POST on 405', async () => {
    const result = await call(new Request(ROUTE, { method: 'PUT', body: '{}' }));
    expect(result.status).toBe(405);
    expect(result.headers.get('allow')).toBe('POST');
  });

  it('accepts requests without Origin and Sec-Fetch-Site (non-browser clients) when the header is set', async () => {
    const request = new Request(ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1' },
      body: JSON.stringify(VALID_BODY),
    });
    expect((await call(request)).status).toBe(200);
  });

  it('uses allowedOrigins when the platform rewrites the request URL', async () => {
    eachform = build({ slotRoute: { allowedOrigins: ['https://app.example.com'] } });
    expect((await call(post(VALID_BODY, { origin: 'https://app.example.com' }))).status).toBe(200);
    expect((await call(post(VALID_BODY))).status).toBe(403);
  });

  it('refuses every request with an Origin when no origin is configured (never trusts Host)', async () => {
    const resolveContext = vi.fn<() => TrustedContext | null>(() => session);
    eachform = build({ resolveContext, slotRoute: {} });
    const result = await call(post(VALID_BODY));
    expect(result.status).toBe(403);
    expect(resolveContext).not.toHaveBeenCalled();
    expect(runtime.requests).toHaveLength(0);
    expect(capture.events.at(-1)).toMatchObject({
      level: 'error',
      fields: { detail: expect.stringContaining('allowedOrigins is not configured') },
    });
    // Construction already warned.
    expect(capture.events.map((event) => event.event)).toContain(
      'eachform.slot.origins_not_configured',
    );
    // Non-browser clients (no Origin) still work.
    const request = new Request(ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1' },
      body: JSON.stringify(VALID_BODY),
    });
    expect((await call(request)).status).toBe(200);
  });

  it('derives the expected origin from the request URL only with trustHostHeader', async () => {
    eachform = build({ slotRoute: { trustHostHeader: true } });
    expect((await call(post(VALID_BODY))).status).toBe(200);
    expect((await call(post(VALID_BODY, { origin: 'https://evil.test' }))).status).toBe(403);
  });

  it.each<[string, SlotRouteOptions]>([
    ['an empty allowedOrigins', { allowedOrigins: [] }],
    ['an origin with a path', { allowedOrigins: ['https://app.example.com/app'] }],
    ['an origin with a trailing slash', { allowedOrigins: ['https://app.example.com/'] }],
    ['an upper-case host', { allowedOrigins: ['https://App.example.com'] }],
    ['a non-http scheme', { allowedOrigins: ['ftp://app.example.com'] }],
    ['a bare host', { allowedOrigins: ['app.example.com'] }],
    ['both settings', { allowedOrigins: [ORIGIN], trustHostHeader: true }],
  ])('refuses %s at construction', (_name, slotRoute) => {
    expect(() =>
      createEachformServer({ appId: 'app_1', environment: 'development', slotRoute }),
    ).toThrow(EachformConfigError);
  });
});

describe('handleSlotRequest: body limits and parsing', () => {
  const rejected: [string, () => Request, number][] = [
    ['text/plain', () => post(VALID_BODY, { 'content-type': 'text/plain' }), 415],
    [
      'form encoding',
      () => post(VALID_BODY, { 'content-type': 'application/x-www-form-urlencoded' }),
      415,
    ],
    [
      'a non-UTF-8 charset',
      () => post(VALID_BODY, { 'content-type': 'application/json; charset=latin1' }),
      415,
    ],
    [
      'a body over 16 KiB',
      () => post({ ...VALID_BODY, slotContext: { jobId: 'x'.repeat(17_000) } }),
      413,
    ],
    ['malformed JSON', () => post('{"slot":'), 400],
    [
      'duplicate keys',
      () => post('{"slot":"job.details.sidebar","slot":"other.slot.name","slotContext":{}}'),
      400,
    ],
    [
      'an escaped lone surrogate',
      () => post('{"slot":"job.details.sidebar","slotContext":{"jobId":"\\ud800"}}'),
      400,
    ],
    ['a byte-order mark', () => post(`﻿${JSON.stringify(VALID_BODY)}`), 400],
    ['a missing slotContext', () => post({ slot: 'job.details.sidebar' }), 400],
    ['an invalid slot name', () => post({ slot: '../etc', slotContext: {} }), 400],
    ['an unknown slot', () => post({ slot: 'job.list.header', slotContext: {} }), 404],
    [
      'a slotContext that fails the slot schema',
      () => post({ ...VALID_BODY, slotContext: { jobId: 42 } }),
      400,
    ],
  ];
  for (const [name, request, status] of rejected) {
    it(`rejects ${name} with ${status}`, async () => {
      const result = await call(request());
      expect(result.status).toBe(status);
      expect(runtime.requests).toHaveLength(0);
    });
  }

  it('rejects a declared Content-Length over the limit without reading the body', async () => {
    const result = await call(post(VALID_BODY, { 'content-length': '999999' }));
    expect(result.status).toBe(413);
  });

  it('enforces a streamed body limit when Content-Length is absent', async () => {
    eachform = build({ slotRoute: { allowedOrigins: [ORIGIN], maxBodyBytes: 64 } });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 10; i += 1)
          controller.enqueue(new TextEncoder().encode('{"pad":"xxxxxxxxxxxxxxxx"}'));
        controller.close();
      },
    });
    const request = new Request(ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1' },
      body: stream,
      duplex: 'half',
    });
    expect((await call(request)).status).toBe(413);
  });
});

describe('handleSlotRequest: trusted context and runtime failures', () => {
  it('returns 401 when resolveContext finds no session', async () => {
    session = null;
    const result = await call(post(VALID_BODY));
    expect(result.status).toBe(401);
    expect(runtime.requests).toHaveLength(0);
  });

  it('authenticates before the slot lookup: the same 401 for unknown slots', async () => {
    session = null;
    const unknown = await call(post({ slot: 'billing.invoice.sidebar', slotContext: {} }));
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual({ error: 'unauthenticated' });
    session = TENANT_A;
    expect((await call(post({ slot: 'billing.invoice.sidebar', slotContext: {} }))).status).toBe(
      404,
    );
  });

  it('returns 500 with only a diagnosticId when resolveContext throws', async () => {
    eachform = build({
      resolveContext: () => {
        throw new Error('session store exploded at 10.0.0.5');
      },
    });
    const result = await call(post(VALID_BODY));
    expect(result.status).toBe(500);
    expect(Object.keys(result.body).toSorted()).toEqual(['diagnosticId', 'error']);
    expect(result.text).not.toContain('10.0.0.5');
    const logged = capture.events.find((event) => event.event === 'eachform.slot.request_failed');
    expect(logged?.fields['diagnosticId']).toBe(result.body.diagnosticId);
  });

  it('returns 500 when resolveContext returns an invalid context', async () => {
    session = { tenantId: 'tenant a', actor: { id: 'u', roles: [] } };
    expect((await call(post(VALID_BODY))).status).toBe(500);
    expect(runtime.requests).toHaveLength(0);
  });

  it('returns 500 when no resolveContext is configured', async () => {
    eachform = createEachformServer({
      appId: 'app_1',
      environment: 'development',
      runtime: { url: runtime.url, keyId: TEST_KEY_ID, secret: TEST_SECRET_HEX },
      logger: capture.logger,
      slotRoute: { allowedOrigins: [ORIGIN] },
    });
    eachform.slot('job.details.sidebar', {
      version: '1.0.0',
      description: 'x',
      context: { type: 'object' },
    });
    expect((await call(post(VALID_BODY))).status).toBe(500);
  });

  const failures: [string, (request: RecordedRequest) => FakeResponse][] = [
    ['HTTP 401', () => ({ status: 401 })],
    ['HTTP 503', () => ({ status: 503 })],
    ['bad JSON', () => ({ body: '{"panels":' })],
    ['a mismatched traceId', resolution([], { traceId: 'ffffffffffffffffffffffffffffffff' })],
    ['an invalid UI tree', resolution([bare({ type: 'script', src: 'x' })])],
    [
      'a tree over 200 nodes',
      resolution([
        bare({
          type: 'stack',
          children: Array.from({ length: 5 }, () => ({
            type: 'stack',
            children: Array.from({ length: 40 }, () => ({ type: 'text', value: 'x' })),
          })),
        }),
      ]),
    ],
    ['a tree deeper than 12', resolution([bare(nest(13))])],
    ['an HTML-ish node', resolution([bare({ type: 'text', value: 'x', html: '<b>' })])],
    [
      'a tree without data',
      resolution([panel('f-one', { tree: { protocol: 1, root: TREE.root } })]),
    ],
    [
      'a binding to an undeclared data key',
      resolution([bare({ type: 'text', value: { bind: 'data.secret.value' } })]),
    ],
    [
      'panel data keys that differ from the tree',
      resolution([
        panel('f-one', { data: { other: { resource: 'jobs.get', input: { jobId: 'job_1' } } } }),
      ]),
    ],
    [
      'a data call to another resource than the tree declares',
      resolution([panel('f-one', { data: { job: { resource: 'users.list', input: {} } } })]),
    ],
    ['duplicate panels', resolution([panel('f-one'), panel('f-one')])],
    ['17 panels', resolution(Array.from({ length: 17 }, (_, i) => panel(`f-${i}`)))],
    ['an upper-case panel id', resolution([panel('f-one', { panelId: 'Inspection' })])],
    ['a destroyed connection', () => ({ destroy: true })],
    [
      'a resolution without a response MAC',
      (request) => ({ ...resolution([panel('installation-compliance')])(request), sign: false }),
    ],
    [
      'a resolution with a forged response MAC',
      (request) => ({
        ...resolution([panel('installation-compliance')])(request),
        headers: { 'x-eachform-response-signature': `v1=${'a'.repeat(64)}` },
      }),
    ],
  ];
  for (const [name, reply] of failures) {
    it(`returns 503 without internals on ${name}`, async () => {
      runtime.handler = reply;
      const result = await call(post(VALID_BODY));
      expect(result.status).toBe(503);
      expect(Object.keys(result.body).toSorted()).toEqual(['diagnosticId', 'error']);
      expect(result.body.error).toBe('unavailable');
      for (const leak of ['127.0.0.1', runtime.url, TEST_KEY_ID, 'resolve-slot', 'HTTP'])
        expect(result.text).not.toContain(leak);
      expect(resolve).not.toHaveBeenCalled();
    });
  }

  it('returns 503 without internals on a slow runtime', async () => {
    // The answer is held (1.5 s real time) while the runtime deadline passes on the manual clock.
    const reached = deferred();
    runtime.handler = (request) => {
      reached.resolve();
      return { ...resolution([])(request), delayMs: 1500 };
    };
    const pending = call(post(VALID_BODY));
    await reached.promise;
    deadlines().advance(DEFAULT_RUNTIME_TIMEOUT_MS);
    const result = await pending;
    expect(result.status).toBe(503);
    expect(Object.keys(result.body).toSorted()).toEqual(['diagnosticId', 'error']);
    expect(result.body.error).toBe('unavailable');
    for (const leak of ['127.0.0.1', runtime.url, TEST_KEY_ID, 'resolve-slot', 'HTTP'])
      expect(result.text).not.toContain(leak);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('logs an unauthenticated resolution at error level', async () => {
    runtime.handler = (request) => ({ ...resolution([])(request), sign: false });
    expect((await call(post(VALID_BODY))).status).toBe(503);
    expect(capture.events.at(-1)).toMatchObject({
      level: 'error',
      event: 'eachform.slot.request_failed',
      fields: { code: 'unavailable' },
    });
    expect(String(capture.events.at(-1)?.fields['detail'])).toContain('unauthenticated_response');
  });

  it('returns 503 when the runtime is unreachable', async () => {
    await runtime.close();
    const result = await call(post(VALID_BODY));
    expect(result.status).toBe(503);
    expect(result.text).not.toContain('127.0.0.1');
    runtime = await startFakeRuntime(resolution([]));
  });
});

/** A panel whose tree has the given root and no data. */
function bare(root: Record<string, unknown>) {
  return panel('f-one', { tree: { protocol: 1, data: {}, root }, data: {} });
}

function nest(depth: number): Record<string, unknown> {
  return depth <= 1
    ? { type: 'text', value: 'leaf' }
    : { type: 'stack', children: [nest(depth - 1)] };
}

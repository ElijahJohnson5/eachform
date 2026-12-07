import type { UiTree } from '@eachform/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import { EachformConfigError } from './errors.ts';
import { startFakeRuntime } from './fake-runtime.ts';
import type { FakePage, FakeRuntime, NavigationCall, PageCall } from './fake-runtime.ts';
import type { PageAuthorizeArgs } from './registry.ts';
import { createEachformServer } from './server.ts';
import type { EachformServer } from './server.ts';
import { CSRF_HEADER } from './slot-handler.ts';
import { captureLogger } from './testing.ts';
import type { CapturingLogger } from './testing.ts';

const ORIGIN = 'http://app.test';
const ROUTE = `${ORIGIN}/api/eachform/pages`;

const LIST_TREE = {
  protocol: 1,
  data: { view: { resource: 'jobs.list', input: { status: 'scheduled' } } },
  root: {
    type: 'list',
    items: { bind: 'data.view.items' },
    item: { type: 'keyValue', items: [{ label: 'Job', value: { bind: 'item.title' } }] },
  },
} as const satisfies UiTree;

const SUMMARY_TREE = {
  protocol: 1,
  data: { view: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } } },
  root: { type: 'keyValue', items: [{ label: 'Status', value: { bind: 'data.view.status' } }] },
} as const satisfies UiTree;

const OPEN_JOBS: FakePage = {
  slug: 'open-jobs',
  title: 'Open jobs',
  navigation: { label: 'Open jobs', order: 10 },
  audience: { roles: ['supervisor', 'admin'] },
  panel: { feature: 'open-jobs', panelId: 'open-jobs', tree: LIST_TREE },
};
const JOB_SUMMARY: FakePage = {
  slug: 'job-summary',
  title: 'Job summary',
  panel: { feature: 'open-jobs', panelId: 'job-summary', tree: SUMMARY_TREE },
};

const SUPERVISOR_A: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'user_sup', roles: ['supervisor'] },
};
const TECHNICIAN_A: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'user_tech', roles: ['technician'] },
};
const SUPERVISOR_B: TrustedContext = {
  tenantId: 'tenant-b',
  actor: { id: 'user_sup_b', roles: ['supervisor'] },
};

type Authorize = (args: PageAuthorizeArgs) => boolean | Promise<boolean>;

let runtime: FakeRuntime;
let capture: CapturingLogger;
let eachform: EachformServer;
let session: TrustedContext | null;
let authorizePage: Mock<Authorize>;
let listResolve: Mock<(args: { input: unknown; tenantId: string }) => unknown>;

/** Installed pages per tenant: only tenant A has the feature. */
function installed(runtimeCall: PageCall | NavigationCall): readonly FakePage[] {
  return runtimeCall.context.tenantId === 'tenant-a' ? [OPEN_JOBS, JOB_SUMMARY] : [];
}

function build(): EachformServer {
  const server = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    runtime: runtime.config,
    resolveContext: () => session,
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    logger: capture.logger,
    slotRoute: { allowedOrigins: [ORIGIN] },
  });
  server.resource('jobs.list', {
    version: '1.0.0',
    description: 'Jobs the signed-in user can see.',
    input: z.strictObject({ status: z.enum(['scheduled', 'completed']).optional() }),
    output: z.strictObject({
      items: z.array(z.strictObject({ id: z.string(), title: z.string() })),
    }),
    permissions: ['jobs.read'],
    authorize: () => true,
    resolve: (args) => listResolve(args),
  });
  server.resource('jobs.get', {
    version: '1.0.0',
    description: 'One job.',
    input: z.strictObject({ jobId: z.string() }),
    output: z.strictObject({ status: z.string() }),
    permissions: ['jobs.read'],
    authorize: ({ input, tenantId }) => tenantId === 'tenant-a' && input.jobId === 'job_1',
    resolve: () => ({ status: 'scheduled' }),
  });
  server.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'A feature page under /custom/<slug>.',
    context: z.strictObject({ jobId: z.string().min(1).max(128).optional() }),
    permissions: ['jobs.read'],
    resources: ['jobs.list', 'jobs.get'],
    navigation: { placement: 'main', description: 'Main navigation' },
    authorize: (args) => authorizePage(args),
  });
  return server;
}

beforeAll(async () => {
  runtime = await startFakeRuntime();
});

afterAll(async () => {
  await runtime.close();
});

beforeEach(() => {
  runtime.reset();
  runtime.pages = installed;
  capture = captureLogger();
  session = SUPERVISOR_A;
  authorizePage = vi.fn<Authorize>(({ actor }) => !actor.roles.includes('technician'));
  listResolve = vi.fn<(args: { input: unknown; tenantId: string }) => unknown>(({ tenantId }) => ({
    items: [{ id: 'job_1', title: `Install panels (${tenantId})` }],
  }));
  eachform = build();
});

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(ROUTE, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [CSRF_HEADER]: '1',
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function call(request: Request): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await eachform.handlePageRequest(request);
  return { status: response.status, body: JSON.parse(await response.text()) };
}

const OPEN = { surface: 'custom.page', slug: 'open-jobs', pageContext: {} };

describe('pageSurface registration', () => {
  it('exports the surface in the contract, and only then', () => {
    const { bundle } = eachform.exportContract();
    expect(bundle.pageSurfaces).toEqual({
      'custom.page': {
        version: '1.0.0',
        description: 'A feature page under /custom/<slug>.',
        context: 'pageSurface.custom.page.context',
        permissions: ['jobs.read'],
      },
    });
    const plain = createEachformServer({
      appId: 'app_fieldservice',
      environment: 'development',
      logger: capture.logger,
    });
    expect(Object.hasOwn(plain.exportContract().bundle, 'pageSurfaces')).toBe(false);
  });

  it('requires authorize and registered allowlisted resources, whatever their permissions', () => {
    const register = registerOther;
    expect(register({ authorize: undefined })).toThrow(EachformConfigError);
    expect(register({ resources: ['jobs.missing'] })).toThrow(/is not registered/);
    expect(register({ navigation: { placement: 'Main Nav', description: 'x' } })).toThrow(
      /navigation must be/,
    );
    expect(register({})).not.toThrow();
  });

  it('allows a resource whose permissions the surface does not list', () => {
    expect(registerOther({ permissions: [], resources: ['jobs.list'] })).not.toThrow();
    expect(eachform.exportContract().bundle.pageSurfaces?.['other.page']?.permissions).toEqual([]);
  });
});

/** Registers `other.page` with `options` over valid defaults (invalid on purpose in places). */
function registerOther(options: Record<string, unknown>): () => void {
  return () => {
    eachform.pageSurface('other.page', {
      version: '1.0.0',
      description: 'Other.',
      context: z.strictObject({}),
      authorize: () => true,
      ...options,
    });
  };
}

describe('listNavigation', () => {
  it('lists authorized entries for the trusted tenant and actor', async () => {
    const items = await eachform.listNavigation(SUPERVISOR_A);
    expect(items).toEqual([
      {
        surface: 'custom.page',
        feature: 'open-jobs',
        page: 'open-jobs',
        slug: 'open-jobs',
        title: 'Open jobs',
        label: 'Open jobs',
        order: 10,
      },
    ]);
    const sent = runtime.pageCalls[0];
    expect(sent?.context).toMatchObject({ tenantId: 'tenant-a', actor: SUPERVISOR_A.actor });
    expect(authorizePage).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'navigate', feature: 'open-jobs', page: 'open-jobs' }),
    );
  });

  it('lists nothing for a wrong role, another tenant, no session or an outage', async () => {
    expect(await eachform.listNavigation(TECHNICIAN_A)).toEqual([]);
    expect(await eachform.listNavigation(SUPERVISOR_B)).toEqual([]);
    expect(await eachform.listNavigation(null)).toEqual([]);
    runtime.outage = 'error';
    expect(await eachform.listNavigation(SUPERVISOR_A)).toEqual([]);
    expect(capture.events.some((event) => event.event === 'eachform.navigation.unavailable')).toBe(
      true,
    );
  });

  it('applies the audience before authorize, and authorize even inside the audience', async () => {
    // An admin outside nothing: in the audience, but the host says no.
    authorizePage.mockImplementation(() => false);
    expect(await eachform.listNavigation(SUPERVISOR_A)).toEqual([]);
    // In the host's rules but outside the audience: never asked.
    authorizePage.mockClear();
    authorizePage.mockImplementation(() => true);
    expect(await eachform.listNavigation(TECHNICIAN_A)).toEqual([]);
    expect(authorizePage).not.toHaveBeenCalled();
  });

  it('only accepts exactly true from authorize', async () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately not a boolean
    authorizePage.mockImplementation(() => 'yes' as unknown as boolean);
    expect(await eachform.listNavigation(SUPERVISOR_A)).toEqual([]);
    authorizePage.mockImplementation(() => {
      throw new Error('policy store down');
    });
    expect(await eachform.listNavigation(SUPERVISOR_A)).toEqual([]);
  });
});

describe('resolvePage', () => {
  it('renders the page with real data for an authorized actor', async () => {
    const result = await eachform.resolvePage(SUPERVISOR_A, {
      surface: 'custom.page',
      slug: 'open-jobs',
    });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.page.title).toBe('Open jobs');
    expect(result.page.panel.data).toEqual({
      view: { items: [{ id: 'job_1', title: 'Install panels (tenant-a)' }] },
    });
    expect(listResolve).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-a', input: { status: 'scheduled' } }),
    );
    expect(authorizePage).toHaveBeenCalledWith(expect.objectContaining({ operation: 'open' }));
  });

  it('binds the route context into resource inputs', async () => {
    const result = await eachform.resolvePage(SUPERVISOR_A, {
      surface: 'custom.page',
      slug: 'job-summary',
      pageContext: { jobId: 'job_1' },
    });
    expect(result).toMatchObject({
      status: 'ok',
      page: { panel: { data: { view: { status: 'scheduled' } } } },
    });
  });

  it('is not_found for a wrong role, another tenant, an unknown slug and a dropped panel', async () => {
    const open = { surface: 'custom.page', slug: 'open-jobs' };
    expect(await eachform.resolvePage(TECHNICIAN_A, open)).toEqual({ status: 'not_found' });
    expect(await eachform.resolvePage(SUPERVISOR_B, open)).toEqual({ status: 'not_found' });
    expect(await eachform.resolvePage(null, open)).toEqual({ status: 'not_found' });
    expect(
      await eachform.resolvePage(SUPERVISOR_A, { surface: 'custom.page', slug: 'no-such-page' }),
    ).toEqual({ status: 'not_found' });
    expect(
      await eachform.resolvePage(SUPERVISOR_A, { surface: 'custom.page', slug: '../open-jobs' }),
    ).toEqual({ status: 'not_found' });
    // jobs.get's authorize refuses another job: the panel is dropped, the page is not found.
    expect(
      await eachform.resolvePage(SUPERVISOR_A, {
        surface: 'custom.page',
        slug: 'job-summary',
        pageContext: { jobId: 'job_2' },
      }),
    ).toEqual({ status: 'not_found' });
  });

  it('is unavailable with a diagnostic id when the runtime is down', async () => {
    runtime.outage = 'error';
    const result = await eachform.resolvePage(SUPERVISOR_A, {
      surface: 'custom.page',
      slug: 'open-jobs',
    });
    expect(result.status).toBe('unavailable');
  });

  it('drops a page whose tree reads a resource outside the surface allowlist', async () => {
    const secret = {
      ...OPEN_JOBS,
      panel: {
        feature: 'open-jobs',
        panelId: 'open-jobs',
        tree: { ...LIST_TREE, data: { view: { resource: 'customers.export', input: {} } } },
      },
    } satisfies FakePage;
    runtime.pages = () => [secret];
    const result = await eachform.resolvePage(SUPERVISOR_A, {
      surface: 'custom.page',
      slug: 'open-jobs',
    });
    expect(result).toEqual({ status: 'not_found' });
    expect(listResolve).not.toHaveBeenCalled();
  });
});

describe('handlePageRequest', () => {
  it('answers a page-response for an authorized member', async () => {
    const result = await call(post(OPEN));
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ page: { slug: 'open-jobs', title: 'Open jobs' } });
  });

  it('answers the same 404 for a wrong role, another tenant and an unknown slug or surface', async () => {
    const notFound = { status: 404, body: { error: 'not_found' } };
    session = TECHNICIAN_A;
    expect(await call(post(OPEN))).toEqual(notFound);
    session = SUPERVISOR_B;
    expect(await call(post(OPEN))).toEqual(notFound);
    session = SUPERVISOR_A;
    expect(await call(post({ ...OPEN, slug: 'no-such-page' }))).toEqual(notFound);
    expect(await call(post({ ...OPEN, surface: 'other.page' }))).toEqual(notFound);
  });

  it('derives tenant and actor from the session, never from the body', async () => {
    session = SUPERVISOR_B;
    const forged = { ...OPEN, tenantId: 'tenant-a', actor: SUPERVISOR_A.actor };
    expect((await call(post(forged))).status).toBe(400);
    expect(runtime.pageCalls).toEqual([]);
    expect((await call(post(OPEN))).status).toBe(404);
    const sent = runtime.pageCalls[0]?.context;
    expect(sent?.tenantId).toBe('tenant-b');
  });

  it('keeps the slot route protections', async () => {
    expect((await call(post(OPEN, { [CSRF_HEADER]: '' }))).status).toBe(403);
    expect(
      (await call(post(OPEN, { origin: 'http://evil.test', 'sec-fetch-site': 'cross-site' })))
        .status,
    ).toBe(403);
    expect((await call(post(OPEN, { 'content-type': 'text/plain' }))).status).toBe(415);
    session = null;
    expect(await call(post(OPEN))).toEqual({ status: 401, body: { error: 'unauthenticated' } });
    expect(runtime.pageCalls).toEqual([]);
  });

  it('rejects a forged page context before the runtime is called', async () => {
    expect((await call(post({ ...OPEN, pageContext: { jobId: 5 } }))).status).toBe(400);
    expect((await call(post({ ...OPEN, pageContext: { tenantId: 'tenant-b' } }))).status).toBe(400);
    expect(runtime.pageCalls).toEqual([]);
  });
});

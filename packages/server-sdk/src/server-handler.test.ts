// `eachform.handler` (one route for every Eachform path), `resolveUser`, `contextFor` and
// `describe()`.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EachformConfigError } from './errors.ts';
import { routeSegments } from './server-handler.ts';
import type { EachformStudioOptions } from './server-handler.ts';
import { createEachformServer } from './server.ts';
import type { StudioHandlers } from './studio.ts';

const origin = 'https://app.test';
const silent = { info: () => {}, warn: () => {}, error: () => {} };

interface Session {
  readonly org: string;
  readonly user: string;
  readonly role: string;
}

function server(options: { studio?: EachformStudioOptions<Session> } = {}) {
  return createEachformServer<Session>({
    appId: 'demo',
    environment: 'development',
    slotRoute: { allowedOrigins: [origin] },
    logger: silent,
    resolveUser: (request) => {
      const cookie = request.headers.get('cookie') ?? '';
      const match = /session=([a-z]+):([a-z]+):([a-z]+)/u.exec(cookie);
      if (!match) return null;
      const [, org = '', user = '', role = ''] = match;
      return { tenantId: org, id: user, role, host: { org, user, role } };
    },
    ...(options.studio === undefined ? {} : { studio: options.studio }),
  });
}

function browser(path: string, method = 'POST', cookie?: string): Request {
  return new Request(`${origin}${path}`, {
    method,
    headers: {
      origin,
      'content-type': 'application/json',
      'x-eachform-request': '1',
      ...(cookie === undefined ? {} : { cookie }),
    },
    ...(method === 'POST'
      ? { body: JSON.stringify({ slot: 'job.sidebar', slotContext: {} }) }
      : {}),
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('eachform.handler', () => {
  it('sends each path to its route and answers 405 and 404 like separate routes', async () => {
    const eachform = server();
    const slots = await eachform.handler(browser('/api/eachform/slots'));
    expect(slots.status).toBe(401);
    expect(await slots.json()).toMatchObject({ error: 'unauthenticated' });
    const others = await Promise.all(
      ['submit', 'pages', 'page-submit'].map((path) =>
        eachform.handler(browser(`/api/eachform/${path}`)),
      ),
    );
    for (const answer of others) expect([404, 405]).not.toContain(answer.status);
    const get = await eachform.handler(browser('/api/eachform/slots', 'GET'));
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
    const unknown = await Promise.all(
      ['/api/eachform/nope', '/api/eachform/slots/extra', '/elsewhere/slots'].map((path) =>
        eachform.handler(browser(path)),
      ),
    );
    for (const answer of unknown) {
      expect(answer.status).toBe(404);
      // oxlint-disable-next-line no-await-in-loop -- reading bodies already received
      expect(await answer.json()).toEqual({ error: 'not_found' });
    }
  });

  it('answers a browser that navigates to a route with a page in words, not JSON', async () => {
    const eachform = server();
    const sent = new Request(`${origin}/api/eachform/page-submit`, {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/x-www-form-urlencoded',
        'sec-fetch-mode': 'navigate',
        referer: `${origin}/custom/checkout?jobId=job_1&x=%22%3E`,
      },
      body: 'equipment=Ladder',
    });
    const answer = await eachform.handler(sent);
    expect(answer.status).toBe(400);
    expect(answer.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const html = await answer.text();
    expect(html).toContain('Nothing was saved');
    expect(html).toContain('href="/custom/checkout?jobId=job_1&#38;x=%22%3E"');
    // Another site's page is not linked back to.
    const elsewhere = await eachform.handler(
      new Request(`${origin}/api/eachform/pages`, {
        headers: { 'sec-fetch-mode': 'navigate', referer: 'https://evil.test/x' },
      }),
    );
    expect(await elsewhere.text()).toContain('href="/"');
    // The SDK's own fetch is unchanged (here refused for its body, as JSON).
    const fetched = await eachform.handler(browser('/api/eachform/page-submit'));
    expect(fetched.headers.get('content-type')).toContain('json');
  });

  it('is bound, so a framework can export it as it is', async () => {
    const { handler } = server();
    expect((await handler(browser('/api/eachform/slots', 'GET'))).status).toBe(405);
  });

  it('serves Studio paths only with the studio option', async () => {
    const off = await server().handler(browser('/api/eachform/studio/capabilities', 'GET'));
    expect(off.status).toBe(404);
    vi.stubEnv('EACHFORM_STUDIO_URL', '');
    vi.stubEnv('EACHFORM_STUDIO_BROKER_TOKEN', '');
    const unconfigured = await server({ studio: {} }).handler(
      browser('/api/eachform/studio/capabilities', 'GET'),
    );
    expect(unconfigured.status).toBe(503);
    expect(await unconfigured.json()).toEqual({ code: 'studio_not_configured' });
  });

  it("hands the host's own relay the segments below studio/", async () => {
    const seen: string[][] = [];
    const handlers: StudioHandlers = {
      handle: async (_request, segments) => {
        seen.push([...segments]);
        return Response.json({ ok: true });
      },
    };
    const eachform = server({ studio: { handlers: () => handlers } });
    const answer = await eachform.handler(browser('/api/eachform/studio/drafts/abc', 'GET'));
    expect(answer.status).toBe(200);
    expect(seen).toEqual([['drafts', 'abc']]);
    expect(eachform.describe().studio).toEqual({ enabled: true, custom: true, environment: true });
  });

  it('builds the Studio relay from the environment and asks canPublish with the user', async () => {
    vi.stubEnv('EACHFORM_STUDIO_URL', 'http://127.0.0.1:8000');
    vi.stubEnv('EACHFORM_STUDIO_BROKER_TOKEN', 'efm_sb_private');
    const transport = vi.fn<typeof fetch>();
    transport.mockResolvedValueOnce(Response.json({ token: 'efm_ss_private' }));
    transport.mockResolvedValueOnce(
      Response.json({
        appId: 'demo',
        environmentId: '01980000-0000-7000-8000-000000000003',
        tenantId: 'acme',
        actorId: 'dana',
        contractDigest: null,
      }),
    );
    vi.stubGlobal('fetch', transport);
    const users: unknown[] = [];
    const eachform = server({
      studio: {
        canPublish: (user) => {
          users.push(user);
          return user.host.role === 'owner';
        },
      },
    });
    const answer = await eachform.handler(
      browser('/api/eachform/studio/capabilities', 'GET', 'session=acme:dana:admin'),
    );
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ tenantId: 'acme', canPublish: false });
    expect(users).toEqual([
      {
        tenantId: 'acme',
        id: 'dana',
        role: 'admin',
        roles: ['admin'],
        host: { org: 'acme', user: 'dana', role: 'admin' },
      },
    ]);
    // The exchange carries tenant and actor only.
    const sent = transport.mock.calls[0]?.[1]?.body;
    const exchange = Buffer.isBuffer(sent) ? sent.toString('utf8') : '';
    expect(JSON.parse(exchange)).toMatchObject({
      tenantExternalId: 'acme',
      actorId: 'dana',
    });
    expect(exchange).not.toContain('host');
  });

  it('finds the segments below its base path only', () => {
    expect(routeSegments('https://a.test/api/eachform/studio/x%20y', '/api/eachform')).toEqual([
      'studio',
      'x y',
    ]);
    expect(routeSegments('https://a.test/api/eachformx/slots', '/api/eachform')).toBeUndefined();
    expect(routeSegments('https://a.test/api/eachform/%E0', '/api/eachform')).toBeUndefined();
  });
});

describe('resolveUser', () => {
  it('becomes the trusted context of every route', async () => {
    const eachform = server();
    expect(await eachform.contextFor(browser('/', 'GET'))).toBeNull();
    expect(await eachform.contextFor(browser('/', 'GET', 'session=acme:dana:admin'))).toEqual({
      tenantId: 'acme',
      actor: { id: 'dana', roles: ['admin'] },
    });
  });

  it('cannot be combined with resolveContext', () => {
    expect(() =>
      createEachformServer({
        appId: 'demo',
        environment: 'development',
        logger: silent,
        resolveUser: () => null,
        resolveContext: () => null,
      }),
    ).toThrow(EachformConfigError);
  });

  it('refuses a malformed user', async () => {
    const eachform = createEachformServer({
      appId: 'demo',
      environment: 'development',
      logger: silent,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a host bug on purpose
      resolveUser: () => ({ tenantId: 'acme' }) as never,
    });
    await expect(eachform.contextFor(browser('/', 'GET'))).rejects.toThrow(/malformed/u);
  });
});

describe('describe()', () => {
  it('names what is wired, without secrets', () => {
    const eachform = server();
    eachform.slot('job.sidebar', {
      version: '1.0.0',
      description: 'Sidebar.',
      context: { type: 'object', additionalProperties: false, properties: {} },
    });
    expect(eachform.describe()).toMatchObject({
      appId: 'demo',
      environment: 'development',
      basePath: '/api/eachform',
      resolver: 'resolveUser',
      origins: [origin],
      runtime: false,
      studio: { enabled: false },
      registrations: { slots: ['job.sidebar'], resources: [] },
    });
  });

  it('refuses a base path that is not an absolute path', () => {
    expect(() =>
      createEachformServer({
        appId: 'demo',
        environment: 'development',
        logger: silent,
        basePath: 'api/eachform/',
      }),
    ).toThrow(EachformConfigError);
  });
});

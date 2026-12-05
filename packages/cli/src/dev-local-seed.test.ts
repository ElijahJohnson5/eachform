// `eachform dev --local` seeding: the build-worker token from `seed-dev`, and the Console session
// (sign-in, app, environment, tenant, credentials and CLI token) against a fake Console.
import { describe, expect, it } from 'vitest';

import {
  ConsoleSession,
  buildWorkerToken,
  ensureTarget,
  issueCliToken,
  issueEnvironmentCredential,
} from './dev-local-seed.ts';

const page = (component: string, props: Record<string, unknown> = {}): Response =>
  new Response(JSON.stringify({ component, props: { errors: {}, ...props }, version: 'v1' }), {
    status: 200,
    headers: { 'x-inertia': 'true', 'content-type': 'application/json' },
  });
const redirect = (location: string): Response =>
  new Response(null, { status: 302, headers: { location } });

/** A small Console: sessions by cookie, Inertia JSON pages, redirects after POST. */
function fakeConsole() {
  const state = {
    apps: new Set<string>(),
    envs: new Set<string>(),
    tenants: [] as { external_id: string; studio: boolean }[],
    requests: [] as {
      method: string;
      path: string;
      headers: Record<string, string>;
      body: unknown;
    }[],
  };
  const fetchFn = (url: string, init: RequestInit): Promise<Response> => {
    const { pathname } = new URL(url);
    const method = init.method ?? 'GET';
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}));
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    state.requests.push({ method, path: pathname, headers, body });
    const field = (key: string): unknown =>
      typeof body === 'object' && body !== null ? Reflect.get(body, key) : undefined;
    const signedIn = String(headers['cookie'] ?? '').includes('laravel_session=signed-in');
    if (pathname === '/login' && method === 'GET') {
      if (headers['x-inertia'] === 'true') return Promise.resolve(page('auth/Login'));
      return Promise.resolve(
        new Response('<script data-page="app" type="application/json">{"version":"v1"}</script>', {
          headers: { 'set-cookie': 'XSRF-TOKEN=abc%3D; Path=/' },
        }),
      );
    }
    if (pathname === '/login') {
      if (field('password') !== 'password') return Promise.resolve(redirect('/login'));
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: '/dashboard', 'set-cookie': 'laravel_session=signed-in; Path=/' },
        }),
      );
    }
    if (!signedIn) return Promise.resolve(redirect('/login'));
    if (pathname === '/dashboard') return Promise.resolve(page('dashboard/Show'));
    const appMatch = /^\/orgs\/acme\/apps\/([^/]+)(\/.*)?$/u.exec(pathname);
    if (pathname === '/orgs/acme/applications' && method === 'POST') {
      state.apps.add(String(field('slug')));
      return Promise.resolve(redirect(`/orgs/acme/apps/${String(field('slug'))}`));
    }
    if (pathname === '/orgs/acme/tokens' && method === 'POST') {
      return Promise.resolve(page('tokens/Index', { issued: { token: 'efm_u_local' } }));
    }
    if (appMatch !== null) {
      const [, slug = '', rest = ''] = appMatch;
      if (!state.apps.has(slug)) return Promise.resolve(new Response('', { status: 404 }));
      if (rest === '') return Promise.resolve(page('applications/Show'));
      if (rest === '/environments' && method === 'POST') {
        state.envs.add(String(field('name')));
        return Promise.resolve(
          redirect(`/orgs/acme/apps/${slug}/environments/${String(field('name'))}`),
        );
      }
      const envMatch = /^\/environments\/([^/]+)(\/.*)?$/u.exec(rest);
      const [, env = '', sub = ''] = envMatch ?? [];
      if (!state.envs.has(env)) return Promise.resolve(new Response('', { status: 404 }));
      if (sub === '') return Promise.resolve(page('environments/Show', { tenants: state.tenants }));
      if (sub === '/tenants' && method === 'POST') {
        state.tenants.push({ external_id: String(field('external_id')), studio: false });
        return Promise.resolve(redirect(`/orgs/acme/apps/${slug}/environments/${env}`));
      }
      if (sub === '/tenants/studio-eligibility' && method === 'PUT') {
        for (const tenant of state.tenants)
          if (tenant.external_id === field('external_id')) tenant.studio = true;
        return Promise.resolve(
          new Response(null, {
            status: 303,
            headers: { location: `/orgs/acme/apps/${slug}/environments/${env}` },
          }),
        );
      }
      if (sub === '/guide')
        return Promise.resolve(
          page('environments/Guide', { environmentId: '01a2471b-fc79-7875-a56f-74a0b365ef5e' }),
        );
      if (sub === '/credentials' && method === 'POST') {
        return Promise.resolve(
          page('environments/Credentials', {
            issued: { token: field('studio_broker') === true ? 'efm_sb_x' : 'efm_r_x' },
          }),
        );
      }
    }
    return Promise.resolve(new Response('', { status: 404 }));
  };
  return { state, fetchFn };
}

describe('Console seeding', () => {
  it('reads the build-worker token from seed-dev output', () => {
    const token = `efm_bw_${'x'.repeat(40)}`;
    expect(
      buildWorkerToken(
        `Seeded …\nEACHFORM_ENGINEER_TOKEN=efm_u_a\nEACHFORM_BUILD_WORKER_TOKEN=${token}\n`,
      ),
    ).toBe(token);
    expect(() => buildWorkerToken('nothing')).toThrow(/build-worker token/u);
  });

  it('signs in as the seeded owner and creates the app, environment and Studio tenant once', async () => {
    const { state, fetchFn } = fakeConsole();
    const session = new ConsoleSession(fetchFn, 'http://127.0.0.1:8790');
    await session.login('owner@acme.test', 'password');
    const target = { app: 'shop', environment: 'development', tenant: 'acme' };
    expect(await ensureTarget(session, target)).toEqual({
      environmentId: '01a2471b-fc79-7875-a56f-74a0b365ef5e',
    });
    expect(state.apps).toEqual(new Set(['shop']));
    expect(state.tenants).toEqual([{ external_id: 'acme', studio: true }]);
    const creates = state.requests.filter((r) => r.method !== 'GET').length;
    await ensureTarget(session, target);
    // The second run creates nothing (only re-asserts the Studio opt-in).
    expect(state.requests.filter((r) => r.method !== 'GET').length - creates).toBe(1);
    expect(await issueEnvironmentCredential(session, target, false)).toBe('efm_r_x');
    expect(await issueEnvironmentCredential(session, target, true)).toBe('efm_sb_x');
    expect(await issueCliToken(session)).toBe('efm_u_local');
    const post = state.requests.find((r) => r.method === 'POST' && r.path === '/orgs/acme/tokens');
    expect(post?.headers).toMatchObject({
      'x-inertia': 'true',
      'x-inertia-version': 'v1',
      'sec-fetch-site': 'same-origin',
      'x-xsrf-token': 'abc=',
    });
    expect(post?.body).toEqual({
      name: 'eachform dev --local',
      scopes: [
        'contracts:write',
        'drafts:write',
        'builds:write',
        'releases:approve',
        'installations:write',
      ],
      days: 365,
    });
  });

  it('fails with EF0406 when the sign-in is refused', async () => {
    const { fetchFn } = fakeConsole();
    const session = new ConsoleSession(fetchFn, 'http://127.0.0.1:8790');
    // A refused sign-in redirects back to the sign-in page.
    await expect(session.login('owner@acme.test', 'wrong')).rejects.toMatchObject({
      code: 'EF0406',
    });
    const offline = new ConsoleSession(
      () => Promise.reject(new Error('ECONNREFUSED')),
      'http://127.0.0.1:1',
    );
    await expect(offline.login('owner@acme.test', 'password')).rejects.toMatchObject({
      code: 'EF0406',
    });
  });
});

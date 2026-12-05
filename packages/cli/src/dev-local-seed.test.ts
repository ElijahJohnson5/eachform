// `eachform dev --local` provisioning: the `eachform:seed-dev --app … --json` arguments, reading
// its result line, and the warm-run plan (which tokens to ask for, or no seed at all) against a
// fake management API.
import { describe, expect, it } from 'vitest';

import { parseSeed, plan, seedArgs } from './dev-local-seed.ts';
import type { Stored } from './dev-local-seed.ts';

const ENV_ID = '0193a5b0-7e1c-7cc2-8b1a-6f0e5d4c3b2a';
const OTHER_ENV_ID = '0193a5b0-7e1c-7cc2-8b1a-6f0e5d4c3b2b';
const token = (prefix: string): string => `efm_${prefix}_${'A'.repeat(43)}`;
const TARGET = { app: 'shop', environment: 'development', tenant: 'acme-dev' };
const URL_BASE = 'http://127.0.0.1:8790';

describe('seedArgs', () => {
  it('names the target and only the tokens asked for', () => {
    expect(seedArgs(TARGET, ['cli', 'buildWorker'])).toEqual([
      'eachform:seed-dev',
      '--app',
      'shop',
      '--environment',
      'development',
      '--tenant',
      'acme-dev',
      '--cli-token',
      '--build-worker',
      '--json',
    ]);
    expect(seedArgs({ ...TARGET, tenant: undefined }, [])).toEqual([
      'eachform:seed-dev',
      '--app',
      'shop',
      '--environment',
      'development',
      '--json',
    ]);
  });
});

describe('parseSeed', () => {
  const line = JSON.stringify({
    seed: 'eachform-dev',
    organization: 'acme',
    owner: 'owner@acme.test',
    app: 'shop',
    environment: { id: ENV_ID, name: 'development' },
    tenant: { externalId: 'acme-dev', studioEnabled: true },
    tokens: { runtime: token('r'), cli: token('u') },
  });

  it('reads the result line among log lines', () => {
    const seeded = parseSeed(`[info] migrating\n{"level":"info"}\n${line}\n`, ['runtime', 'cli']);
    expect(seeded).toEqual({
      environmentId: ENV_ID,
      tenant: 'acme-dev',
      tokens: { runtime: token('r'), cli: token('u') },
    });
  });

  it('fails closed when a token asked for is missing or the line is absent (EF0406)', () => {
    expect(() => parseSeed(line, ['studioBroker'])).toThrow(/printed no studioBroker token/u);
    expect(() => parseSeed('EACHFORM_CLI_TOKEN=x\n', [])).toThrow(/printed no result line/u);
    const noId = line.replace(ENV_ID, 'not-a-uuid');
    expect(() => parseSeed(noId, [])).toThrow(/no environment id/u);
  });
});

const json = (body: unknown): Promise<Response> =>
  Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));

/** A management API that knows one CLI token, one app with one environment, and its tenants. */
function fakeApi(options: { live?: string; envId?: string; tenants?: unknown[] }) {
  const paths: string[] = [];
  const fetchFn = (url: string, init: RequestInit): Promise<Response> => {
    const path = url.slice(`${URL_BASE}/api/v1`.length);
    paths.push(path);
    const headers = new Headers(init.headers);
    if (headers.get('authorization') !== `Bearer ${options.live}`) {
      return Promise.resolve(new Response('{"message":"Unauthenticated."}', { status: 401 }));
    }
    if (path === '/me') return json({ scopes: [] });
    if (path === '/apps/shop') {
      return json({
        slug: 'shop',
        environments:
          options.envId === undefined ? [] : [{ id: options.envId, name: 'development' }],
      });
    }
    if (path === '/apps/shop/environments/development/tenants') {
      return json({ tenants: options.tenants ?? [] });
    }
    return Promise.resolve(new Response('{}', { status: 404 }));
  };
  return { fetchFn, paths };
}

const allTokens = {
  runtime: token('r'),
  studioBroker: token('sb'),
  cli: token('u'),
  buildWorker: token('b'),
};
const warm: Stored = { environmentId: ENV_ID, tokens: allTokens };
const studio = [{ externalId: 'acme-dev', studioEnabled: true }];

describe('plan', () => {
  it('asks for every token on a new stack', async () => {
    const { fetchFn } = fakeApi({});
    expect(await plan(fetchFn, URL_BASE, TARGET, { environmentId: undefined, tokens: {} })).toEqual(
      { seed: true, tokens: ['runtime', 'studioBroker', 'cli', 'buildWorker'], verified: false },
    );
  });

  it('seeds nothing when the stored tokens and the control plane agree (warm run)', async () => {
    const { fetchFn, paths } = fakeApi({ live: allTokens.cli, envId: ENV_ID, tenants: studio });
    expect(await plan(fetchFn, URL_BASE, TARGET, warm)).toEqual({
      seed: false,
      tokens: [],
      verified: true,
    });
    expect(paths).toEqual(['/me', '/apps/shop', '/apps/shop/environments/development/tenants']);
  });

  it('asks only for a new CLI token when the stored one is dead', async () => {
    const { fetchFn } = fakeApi({ live: 'another', envId: ENV_ID, tenants: studio });
    expect(await plan(fetchFn, URL_BASE, TARGET, warm)).toEqual({
      seed: true,
      tokens: ['cli'],
      verified: false,
    });
  });

  it('replaces the environment tokens when the environment is another one', async () => {
    const { fetchFn } = fakeApi({ live: allTokens.cli, envId: OTHER_ENV_ID, tenants: studio });
    expect(await plan(fetchFn, URL_BASE, TARGET, warm)).toEqual({
      seed: true,
      tokens: ['runtime', 'studioBroker'],
      verified: true,
    });
  });

  it('seeds without new tokens when the dev tenant is not mapped or not in Studio', async () => {
    const off = [{ externalId: 'acme-dev', studioEnabled: false }];
    const { fetchFn } = fakeApi({ live: allTokens.cli, envId: ENV_ID, tenants: off });
    expect(await plan(fetchFn, URL_BASE, TARGET, warm)).toEqual({
      seed: true,
      tokens: [],
      verified: true,
    });
    const none = fakeApi({ live: allTokens.cli, envId: ENV_ID, tenants: [] });
    expect(await plan(none.fetchFn, URL_BASE, TARGET, warm)).toEqual({
      seed: true,
      tokens: [],
      verified: true,
    });
  });
});

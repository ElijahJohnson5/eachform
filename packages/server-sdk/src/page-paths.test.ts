// Nested page paths (ADR-0039): a page is resolved by its own path (its parents' slugs, then its
// slug) or by its slug alone (an old flat URL, which the host redirects); any other path, and any
// malformed one, is the same `not_found` as an unknown page. The page carries its trail and its
// feature's parents to the browser.

import type { UiTree } from '@eachform/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import { startFakeRuntime } from './fake-runtime.ts';
import type { FakePage, FakeRuntime } from './fake-runtime.ts';
import { createEachformServer } from './server.ts';
import type { EachformServer } from './server.ts';
import { CSRF_HEADER } from './slot-handler.ts';
import { captureLogger } from './testing.ts';

const ORIGIN = 'http://app.test';
const TREE = {
  protocol: 1,
  data: {},
  root: { type: 'text', value: 'Hello' },
} as const satisfies UiTree;

const page = (slug: string, title: string, parent?: string): FakePage => ({
  slug,
  title,
  ...(parent === undefined ? {} : { parent }),
  panel: { feature: 'equipment', panelId: slug, tree: TREE },
});

const PAGES = [
  { ...page('equipment', 'Equipment'), navigation: { label: 'Equipment', order: 50 } },
  page('equipment-checkout', 'Check out equipment', 'equipment'),
  page('checkout-return', 'Return equipment', 'equipment-checkout'),
  // Another feature's page: its parents are not this feature's.
  { ...page('notes', 'Notes'), panel: { feature: 'notes', panelId: 'notes', tree: TREE } },
];

const SUPERVISOR: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'user_sup', roles: ['supervisor'] },
};

let runtime: FakeRuntime;
let eachform: EachformServer;

beforeAll(async () => {
  runtime = await startFakeRuntime();
});

afterAll(async () => {
  await runtime.close();
});

beforeEach(() => {
  runtime.reset();
  runtime.pages = () => PAGES;
  eachform = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    runtime: runtime.config,
    resolveContext: () => SUPERVISOR,
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    logger: captureLogger().logger,
    slotRoute: { allowedOrigins: [ORIGIN] },
  });
  eachform.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'A feature page under /custom/<path>.',
    context: z.strictObject({ jobId: z.string().min(1).max(128).optional() }),
    permissions: ['jobs.read'],
    authorize: () => true,
  });
});

const resolve = async (path: string | readonly string[]) =>
  eachform.resolvePage(SUPERVISOR, { surface: 'custom.page', path });

describe('resolvePage by path', () => {
  it('serves a page at its own path, with its trail and its feature’s parents', async () => {
    const result = await resolve(['equipment', 'equipment-checkout']);
    expect(result).toMatchObject({
      status: 'ok',
      path: ['equipment', 'equipment-checkout'],
      canonical: true,
      page: {
        slug: 'equipment-checkout',
        trail: [{ slug: 'equipment', title: 'Equipment' }],
        parents: { 'equipment-checkout': 'equipment', 'checkout-return': 'equipment-checkout' },
      },
    });
    expect(await resolve('equipment/equipment-checkout/checkout-return')).toMatchObject({
      status: 'ok',
      canonical: true,
      page: {
        trail: [
          { slug: 'equipment', title: 'Equipment' },
          { slug: 'equipment-checkout', title: 'Check out equipment' },
        ],
      },
    });
  });

  it('serves a top page at its slug with no trail', async () => {
    const result = await resolve('equipment');
    expect(result).toMatchObject({ status: 'ok', path: ['equipment'], canonical: true });
    if (result.status !== 'ok') return;
    expect(result.page.trail).toBeUndefined();
  });

  it('serves a nested page at its old flat URL as not canonical, to redirect', async () => {
    expect(await resolve('equipment-checkout')).toMatchObject({
      status: 'ok',
      path: ['equipment', 'equipment-checkout'],
      canonical: false,
    });
    // `slug` alone behaves the same.
    expect(
      await eachform.resolvePage(SUPERVISOR, { surface: 'custom.page', slug: 'checkout-return' }),
    ).toMatchObject({
      status: 'ok',
      path: ['equipment', 'equipment-checkout', 'checkout-return'],
      canonical: false,
    });
  });

  it.each([
    ['a wrong parent', 'notes/equipment-checkout'],
    ['a parent left out', 'equipment/checkout-return'],
    ['the chain reversed', 'equipment-checkout/equipment'],
    ['a top page under another', 'notes/equipment'],
    ['an unknown page', 'equipment/no-such-page'],
    ['dot dot', 'equipment/../equipment-checkout'],
    ['an empty segment', 'equipment//equipment-checkout'],
    ['a trailing slash', 'equipment/'],
    ['an encoded slash', 'equipment%2Fequipment-checkout'],
    ['upper case', 'Equipment'],
    ['too deep', 'equipment/equipment-checkout/checkout-return/more'],
  ])('is not_found for %s', async (_name, path) => {
    expect(await resolve(path)).toEqual({ status: 'not_found' });
  });

  it('is not_found for hostile segments from a catch-all route', async () => {
    for (const segments of [[], ['equipment/equipment-checkout'], ['..'], ['equipment', '']]) {
      // oxlint-disable-next-line no-await-in-loop -- a few cases, in order
      expect(await resolve(segments)).toEqual({ status: 'not_found' });
    }
    // Nothing malformed reaches the runtime.
    expect(runtime.pageCalls).toHaveLength(0);
  });

  it('passes the trail and parents to the browser', async () => {
    const response = await eachform.handlePageRequest(
      new Request(`${ORIGIN}/api/eachform/pages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [CSRF_HEADER]: '1',
          origin: ORIGIN,
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({
          surface: 'custom.page',
          slug: 'equipment-checkout',
          pageContext: {},
        }),
      }),
    );
    expect(response.status).toBe(200);
    const body = JSON.parse(await response.text());
    expect(body.page.trail).toEqual([{ slug: 'equipment', title: 'Equipment' }]);
    expect(body.page.parents).toEqual({
      'equipment-checkout': 'equipment',
      'checkout-return': 'equipment-checkout',
    });
  });
});

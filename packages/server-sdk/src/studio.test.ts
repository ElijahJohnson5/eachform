import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TrustedContext } from './context.ts';
import { createStudioHandlers, STUDIO_INSTANCE_HEADER, studioInstanceFor } from './studio.ts';

const origin = 'https://fieldops.test';
const digest = `sha256:${'a'.repeat(64)}`;
const draftId = '01980000-0000-7000-8000-000000000001';
const featureId = '01980000-0000-7000-8000-000000000002';
const author: TrustedContext = { tenantId: 'tenant-a', actor: { id: 'admin-a', roles: ['admin'] } };
const capabilities = {
  appId: 'fieldservice',
  environmentId: '01980000-0000-7000-8000-000000000003',
  tenantId: 'tenant-a',
  actorId: 'admin-a',
  contractDigest: digest,
};
const draft = { featureId, draftId, slug: 'studio-tenant-test', revision: 1, sourceDigest: digest };

function browser(method = 'GET', init: RequestInit = {}): Request {
  const headers = new Headers({
    ...(method === 'POST' ? { origin } : {}),
    'x-eachform-request': '1',
    cookie: 'host-session=private',
  });
  for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
  return new Request(`${origin}/api/eachform/studio`, { ...init, method, headers });
}

function instanceOf(context: TrustedContext): RequestInit {
  return { headers: { [STUDIO_INSTANCE_HEADER]: studioInstanceFor(context) } };
}

function relay(resolveAuthor: () => Promise<TrustedContext | null> = async () => author) {
  return createStudioHandlers({
    allowedOrigin: origin,
    controlPlane: { url: 'http://127.0.0.1:8000', brokerToken: 'efm_sb_private' },
    resolveAuthor,
  });
}

function stubExchange(): ReturnType<typeof vi.fn<typeof fetch>> {
  const transport = vi.fn<typeof fetch>();
  transport.mockResolvedValueOnce(Response.json({ token: 'efm_ss_private', expiresAt: 'unused' }));
  vi.stubGlobal('fetch', transport);
  return transport;
}

afterEach(() => vi.unstubAllGlobals());

describe('Studio host relay', () => {
  it('uses the current host actor and keeps both tokens on server-only requests', async () => {
    const transport = stubExchange();
    transport.mockResolvedValueOnce(
      Response.json({ ...capabilities, token: 'never_return', extra: 'never_return' }),
    );
    const response = await relay().handle(browser(), ['capabilities']);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      ...capabilities,
      instance: studioInstanceFor(author),
      canDraft: true,
      canPublish: true,
      authoring: null,
      preview: { data: 'synthetic' },
    });
    expect(transport.mock.calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:8000/api/v1/studio/sessions',
      'http://127.0.0.1:8000/api/v1/studio/capabilities',
    ]);
    const exchange = transport.mock.calls[0]?.[1];
    expect(exchange?.headers).toMatchObject({ authorization: 'Bearer efm_sb_private' });
    expect(new Headers(exchange?.headers).has('cookie')).toBe(false);
    const sent = exchange?.body;
    if (!(sent instanceof Uint8Array)) throw new Error('the exchange must send a JSON body');
    expect(JSON.parse(new TextDecoder().decode(sent))).toEqual({
      tenantExternalId: 'tenant-a',
      actorId: 'admin-a',
      role: 'admin',
      audience: 'studio',
      nonce: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(transport.mock.calls[1]?.[1]?.headers).toEqual({
      accept: 'application/json',
      authorization: 'Bearer efm_ss_private',
    });
  });

  it('relays only fixture draft operations and discards unrecognized response data', async () => {
    const transport = stubExchange();
    transport.mockResolvedValueOnce(
      Response.json({ ...draft, source: 'never_return' }, { status: 201 }),
    );
    transport.mockResolvedValueOnce(Response.json({ token: 'efm_ss_next' }));
    transport.mockResolvedValueOnce(Response.json(draft));
    const studio = relay();
    const created = await studio.handle(browser('POST'), ['drafts']);
    const loaded = await studio.handle(browser(), ['drafts', draftId]);

    expect(created.status).toBe(201);
    expect(await created.json()).toEqual(draft);
    expect(loaded.status).toBe(200);
    expect(await loaded.json()).toEqual(draft);
    expect(transport.mock.calls[1]?.[1]?.body).toBeUndefined();
    expect(transport.mock.calls[3]?.[0]).toBe(
      `http://127.0.0.1:8000/api/v1/studio/drafts/${draftId}`,
    );
  });

  it('accepts the empty body stream a framework passes with a POST', async () => {
    const transport = stubExchange();
    transport.mockResolvedValueOnce(Response.json(draft));
    const empty = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
    const saved = await relay().handle(browser('POST', { body: empty, duplex: 'half' }), [
      'drafts',
    ]);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual(draft);
  });

  it('rejects foreign or missing mutation origins, browser API tokens and arbitrary path or body', async () => {
    const resolveAuthor = vi.fn<() => Promise<TrustedContext | null>>(async () => author);
    const studio = relay(resolveAuthor);
    const checks = await Promise.all([
      studio.handle(browser('POST', { headers: { origin: 'https://other.test' } }), ['drafts']),
      studio.handle(browser('POST', { headers: { origin: '' } }), ['drafts']),
      studio.handle(browser('GET', { headers: { authorization: 'Bearer api-token' } }), [
        'capabilities',
      ]),
      studio.handle(browser('GET', { headers: { 'sec-fetch-site': 'cross-site' } }), [
        'capabilities',
      ]),
      studio.handle(browser('GET', { headers: { 'x-eachform-request': '' } }), ['capabilities']),
      studio.handle(browser(), ['drafts', '../publish']),
      studio.handle(browser('POST', { body: JSON.stringify({ tenantId: 'tenant-b' }) }), [
        'drafts',
      ]),
    ]);
    expect(checks.map((response) => response.status)).toEqual([403, 403, 403, 403, 403, 404, 400]);
    expect(resolveAuthor).not.toHaveBeenCalled();
  });

  it('reauthorizes after a downgrade and refuses a mismatched actor or tenant before disclosure', async () => {
    const transport = stubExchange();
    transport.mockResolvedValueOnce(Response.json({ ...capabilities, tenantId: 'tenant-b' }));
    const resolveAuthor = vi
      .fn<() => Promise<TrustedContext | null>>()
      .mockResolvedValueOnce(author)
      .mockResolvedValueOnce({ ...author, actor: { id: 'admin-a', roles: ['technician'] } })
      .mockResolvedValueOnce(null);
    const studio = relay(resolveAuthor);

    const invalid = await studio.handle(browser(), ['capabilities']);
    expect(invalid.status).toBe(503);
    expect(await invalid.json()).toEqual({ code: 'studio_unavailable' });
    expect((await studio.handle(browser(), ['capabilities'])).status).toBe(403);
    expect((await studio.handle(browser(), ['capabilities'])).status).toBe(403);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('refuses a page rendered for another tenant or actor before any exchange', async () => {
    const transport = stubExchange();
    transport.mockResolvedValueOnce(Response.json(draft));
    const resolveAuthor = vi.fn<() => Promise<TrustedContext | null>>(async () => author);
    const studio = relay(resolveAuthor);
    const otherTenant = studioInstanceFor({ ...author, tenantId: 'tenant-b' });
    const otherActor = studioInstanceFor({ ...author, actor: { id: 'admin-b', roles: ['admin'] } });
    expect(new Set([studioInstanceFor(author), otherTenant, otherActor]).size).toBe(3);
    const changed = await Promise.all(
      [otherTenant, otherActor, ''].map(async (instance) => {
        const response = await studio.handle(
          browser('POST', { headers: { [STUDIO_INSTANCE_HEADER]: instance } }),
          ['drafts'],
        );
        return { status: response.status, body: await response.json() };
      }),
    );
    expect(changed).toEqual(
      Array.from({ length: 3 }, () => ({ status: 409, body: { code: 'studio_context_changed' } })),
    );
    expect(transport).not.toHaveBeenCalled();

    // The page's own instance goes through; the header is never sent upstream.
    const saved = await studio.handle(browser('POST', instanceOf(author)), ['drafts']);
    expect(saved.status).toBe(200);
    expect(transport).toHaveBeenCalledTimes(2);
    for (const [, init] of transport.mock.calls) {
      expect(new Headers(init?.headers).has(STUDIO_INSTANCE_HEADER)).toBe(false);
    }

    // An author check failure still answers first, and the instance never stands in for one.
    resolveAuthor.mockResolvedValueOnce(null);
    const anonymous = await studio.handle(browser('GET', instanceOf(author)), ['capabilities']);
    expect(anonymous.status).toBe(403);
    expect(await anonymous.json()).toEqual({ code: 'studio_author_required' });
  });

  it('returns a uniform missing response and never discloses upstream error details', async () => {
    const transport = stubExchange();
    transport.mockResolvedValueOnce(Response.json({ secret: 'upstream-only' }, { status: 404 }));
    const missing = await relay().handle(browser(), ['drafts', draftId]);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ code: 'not_found' });
  });

  it('refuses plaintext off loopback and never follows loopback redirects', async () => {
    expect(() =>
      createStudioHandlers({
        allowedOrigin: origin,
        controlPlane: { url: 'http://management.test', brokerToken: 'private' },
        resolveAuthor: async () => author,
      }),
    ).toThrow('Invalid Studio origin or control plane configuration');
    const transport = vi.fn<typeof fetch>();
    transport.mockResolvedValueOnce(Response.redirect('https://outside.test'));
    vi.stubGlobal('fetch', transport);
    expect((await relay().handle(browser(), ['capabilities'])).status).toBe(503);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.[1]?.redirect).toBe('manual');
  });
});

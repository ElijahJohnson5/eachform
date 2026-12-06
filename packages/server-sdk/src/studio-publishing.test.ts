import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TrustedContext } from './context.ts';
import { createStudioHandlers } from './studio.ts';

const origin = 'https://fieldops.test';
const digest = `sha256:${'a'.repeat(64)}`;
const other = `sha256:${'b'.repeat(64)}`;
const offerId = '01980000-0000-7000-8000-000000000011';
const requestId = '01980000-0000-7000-8000-000000000012';
const author: TrustedContext = { tenantId: 'tenant-a', actor: { id: 'admin-a', roles: ['admin'] } };
const publication = { id: requestId, kind: 'publish', state: 'awaiting_approval' };

function browser(method: string, body?: unknown, type = 'application/json'): Request {
  const headers = new Headers({ 'x-eachform-request': '1', origin });
  if (body !== undefined) headers.set('content-type', type);
  return new Request(`${origin}/api/eachform/studio`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

function relay() {
  return createStudioHandlers({
    allowedOrigin: origin,
    controlPlane: { url: 'http://127.0.0.1:8000', brokerToken: 'efm_sb_private' },
    resolveAuthor: async () => author,
  });
}

function stub(...responses: Response[]): ReturnType<typeof vi.fn<typeof fetch>> {
  const transport = vi.fn<typeof fetch>();
  for (const response of responses) {
    transport.mockResolvedValueOnce(Response.json({ token: 'efm_ss_private' }));
    transport.mockResolvedValueOnce(response);
  }
  vi.stubGlobal('fetch', transport);
  return transport;
}

function sentBody(transport: ReturnType<typeof vi.fn<typeof fetch>>, call: number): unknown {
  const sent = transport.mock.calls[call]?.[1]?.body;
  if (!(sent instanceof Uint8Array)) throw new Error('expected a JSON body');
  return JSON.parse(new TextDecoder().decode(sent));
}

afterEach(() => vi.unstubAllGlobals());

describe('Studio publishing relay', () => {
  it('relays a preview package only when it is for the requested offer and this tenant', async () => {
    const preview = { offer: { id: offerId }, tenant: 'tenant-a', pages: [] };
    const transport = stub(
      Response.json(preview),
      Response.json({ ...preview, tenant: 'tenant-b' }),
      Response.json({ ...preview, offer: { id: requestId } }),
    );
    const studio = relay();
    const ok = await studio.handle(browser('GET'), ['offers', offerId, 'preview']);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual(preview);
    expect(transport.mock.calls[1]?.[0]).toBe(
      `http://127.0.0.1:8000/api/v1/studio/offers/${offerId}/preview`,
    );
    const wrongTenant = await studio.handle(browser('GET'), ['offers', offerId, 'preview']);
    const wrongOffer = await studio.handle(browser('GET'), ['offers', offerId, 'preview']);
    expect([wrongTenant.status, wrongOffer.status]).toEqual([503, 503]);
  });

  it('forwards exactly the reviewed binding digest and nothing else', async () => {
    const transport = stub(Response.json(publication, { status: 201 }));
    const created = await relay().handle(browser('POST', { bindingDigest: digest }), [
      'offers',
      offerId,
      'publication',
    ]);
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual(publication);
    expect(sentBody(transport, 1)).toEqual({ bindingDigest: digest });

    const studio = relay();
    const rejected = await Promise.all([
      studio.handle(browser('POST', { bindingDigest: digest, tenantId: 'tenant-b' }), [
        'offers',
        offerId,
        'publication',
      ]),
      studio.handle(browser('POST', { bindingDigest: 'latest' }), [
        'offers',
        offerId,
        'publication',
      ]),
      studio.handle(browser('POST', { bindingDigest: digest }, 'text/plain'), [
        'offers',
        offerId,
        'publication',
      ]),
      studio.handle(browser('POST', 'x'.repeat(2048)), ['offers', offerId, 'publication']),
      studio.handle(browser('POST'), ['offers', offerId, 'publication']),
      studio.handle(browser('POST', { bindingDigest: digest }), [
        'offers',
        'not-a-uuid',
        'publication',
      ]),
      studio.handle(browser('POST', { bindingDigest: digest }), ['offers', offerId, 'approve']),
    ]);
    expect(rejected.map((response) => response.status)).toEqual([
      400, 400, 400, 400, 400, 404, 404,
    ]);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('forwards a rollback with its target and expected revision', async () => {
    const transport = stub(
      Response.json({ ...publication, kind: 'rollback', state: 'deploying' }, { status: 201 }),
    );
    const body = { targetArtifactDigest: digest, expectedArtifactDigest: other };
    const done = await relay().handle(browser('POST', body), [
      'features',
      'equipment-management',
      'rollback',
    ]);
    expect(done.status).toBe(201);
    expect(transport.mock.calls[1]?.[0]).toBe(
      'http://127.0.0.1:8000/api/v1/studio/features/equipment-management/rollback',
    );
    expect(sentBody(transport, 1)).toEqual(body);
    const traversal = await relay().handle(browser('POST', body), ['features', '..', 'rollback']);
    expect(traversal.status).toBe(404);
  });

  it('passes a refusal through with its code and message, and nothing malformed', async () => {
    const refusal = {
      code: 'rollback_incompatible',
      message: 'Revision 1.0.0 cannot be restored.',
      details: { issues: [{ code: 'version_decreased', at: 'equipment' }] },
    };
    stub(
      Response.json(refusal, { status: 409 }),
      Response.json({ code: 'Not A Code', message: 'x' }, { status: 409 }),
      Response.json({ message: 'secret' }, { status: 500 }),
    );
    const studio = relay();
    const body = { targetArtifactDigest: digest, expectedArtifactDigest: other };
    const refused = await studio.handle(browser('POST', body), [
      'features',
      'equipment-management',
      'rollback',
    ]);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual(refusal);
    const malformed = await studio.handle(browser('POST', body), [
      'features',
      'equipment-management',
      'rollback',
    ]);
    expect(malformed.status).toBe(503);
    const failed = await studio.handle(browser('GET'), ['publications', requestId]);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ code: 'studio_unavailable' });
  });

  it('turns an own feature off and on with only the revision the admin saw (ADR-0042)', async () => {
    const slug = 'studio-tenant-0193a1b2000070008000000000000001';
    const transport = stub(
      Response.json({ feature: slug, state: 'disabled', turnedOffBy: 'tenant' }),
      Response.json({ feature: slug, state: 'enabled', turnedOffBy: null }),
      Response.json({ feature: 'equipment-management', state: 'enabled' }),
    );
    const studio = relay();
    const body = { expectedArtifactDigest: digest };
    const off = await studio.handle(browser('POST', body), ['features', slug, 'turn-off']);
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ feature: slug, state: 'disabled', turnedOffBy: 'tenant' });
    expect(transport.mock.calls[1]?.[0]).toBe(
      `http://127.0.0.1:8000/api/v1/studio/features/${slug}/turn-off`,
    );
    expect(sentBody(transport, 1)).toEqual(body);
    const on = await studio.handle(browser('POST', body), ['features', slug, 'turn-on']);
    expect(on.status).toBe(200);
    // An answer about another feature never reaches the browser.
    const wrong = await studio.handle(browser('POST', body), ['features', slug, 'turn-on']);
    expect(wrong.status).toBe(503);

    const rejected = await Promise.all([
      studio.handle(browser('POST', { ...body, tenantId: 'tenant-b' }), [
        'features',
        slug,
        'turn-off',
      ]),
      studio.handle(browser('POST', { expectedArtifactDigest: 'latest' }), [
        'features',
        slug,
        'turn-off',
      ]),
      studio.handle(browser('POST', body), ['features', slug, 'turn-sideways']),
      studio.handle(browser('POST', body), ['features', '..', 'turn-off']),
    ]);
    expect(rejected.map((response) => response.status)).toEqual([400, 400, 404, 404]);
    expect(transport).toHaveBeenCalledTimes(6);
  });

  it('turns features off and on only for a publisher', async () => {
    const transport = stub();
    const studio = createStudioHandlers({
      allowedOrigin: origin,
      controlPlane: { url: 'http://127.0.0.1:8000', brokerToken: 'efm_sb_private' },
      resolveAuthor: async () => ({ context: author, canPublish: false }),
    });
    const refused = await studio.handle(browser('POST', { expectedArtifactDigest: digest }), [
      'features',
      'equipment-management',
      'turn-off',
    ]);
    expect(refused.status).toBe(403);
    expect(transport).not.toHaveBeenCalled();
  });

  it('refuses a publication status for another request id', async () => {
    stub(Response.json({ ...publication, id: offerId }), Response.json(publication));
    const studio = relay();
    expect((await studio.handle(browser('GET'), ['publications', requestId])).status).toBe(503);
    const ok = await studio.handle(browser('GET'), ['publications', requestId]);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual(publication);
  });

  it('relays a guarded revision blocked by its guard rollout, and an evidence refusal (ADR-0026)', async () => {
    const blocked = {
      ...publication,
      state: 'blocked',
      reason:
        "The app's job.beforeComplete guard rollout is blocked: activation of generation 9 refused: b has not attested readiness",
      nextStep: 'Ask your FieldOps provider to finish the guard rollout.',
      guards: [{ hook: 'job.beforeComplete', state: 'blocked', generation: 9, message: 'x' }],
    };
    const awaiting = {
      ...publication,
      evidence: {
        state: 'missing',
        code: 'evidence_missing',
        reason: 'No provider suite covers job.beforeComplete.',
      },
    };
    stub(Response.json(blocked), Response.json(awaiting));
    const studio = relay();
    const first = await studio.handle(browser('GET'), ['publications', requestId]);
    expect([first.status, await first.json()]).toEqual([200, blocked]);
    const second = await studio.handle(browser('GET'), ['publications', requestId]);
    expect(await second.json()).toEqual(awaiting);
  });

  it('lists features without a body', async () => {
    const transport = stub(Response.json({ features: [] }));
    const listed = await relay().handle(browser('GET'), ['features']);
    expect(listed.status).toBe(200);
    expect(transport.mock.calls[1]?.[1]?.body).toBeUndefined();
  });
});

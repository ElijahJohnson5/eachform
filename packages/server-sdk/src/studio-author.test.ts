import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TrustedContext } from './context.ts';
import { resolvedAuthor } from './studio-author.ts';
import type { StudioAuthor } from './studio-author.ts';
import type { StudioAuthoring } from './studio-authoring.ts';
import { createStudioHandlers, studioInstanceFor } from './studio.ts';

const origin = 'https://fieldops.test';
const digest = `sha256:${'b'.repeat(64)}`;
const offer = '01980000-0000-7000-8000-000000000010';
const publication = '01980000-0000-7000-8000-000000000011';
const author: TrustedContext = { tenantId: 'tenant-a', actor: { id: 'admin-a', roles: ['admin'] } };
const capabilities = {
  appId: 'fieldservice',
  environmentId: '01980000-0000-7000-8000-000000000003',
  tenantId: 'tenant-a',
  actorId: 'admin-a',
  contractDigest: null,
};

type Resolve = () => Promise<TrustedContext | StudioAuthor | null>;

function relay(
  resolveAuthor: Resolve,
  extra: { authoring?: boolean; features?: string[]; blank?: boolean } = {},
) {
  const engine: StudioAuthoring = {
    pins: { catalog: digest, contract: digest },
    view: () => ({}),
    respond: async () => ({ kind: 'refuse', refusal: { code: 'unused', message: 'unused' } }),
    prepareCandidate: () => ({ kind: 'refuse', refusal: { code: 'unused', message: 'unused' } }),
  };
  return createStudioHandlers({
    allowedOrigin: origin,
    controlPlane: { url: 'http://127.0.0.1:8000', brokerToken: 'efm_sb_private' },
    resolveAuthor,
    ...(extra.authoring ? { authoring: engine } : {}),
    ...(extra.features ? { authoringFeatures: extra.features } : {}),
    ...(extra.blank ? { authoringBlank: true } : {}),
  });
}

function post(body: unknown): Request {
  return new Request(`${origin}/api/eachform/studio`, {
    method: 'POST',
    headers: { origin, 'x-eachform-request': '1', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function get(): Request {
  return new Request(`${origin}/api/eachform/studio`, { headers: { 'x-eachform-request': '1' } });
}

function stubTransport(): ReturnType<typeof vi.fn<typeof fetch>> {
  const transport = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', transport);
  return transport;
}

const session = () => Response.json({ token: 'efm_ss_private', expiresAt: 'unused' });

afterEach(() => vi.unstubAllGlobals());

describe('Studio publisher eligibility (canPublish)', () => {
  it('defaults to publishing for a bare context and withholds it only on an explicit false', () => {
    const both = { context: author, canDraft: true, canPublish: true };
    expect(resolvedAuthor(author)).toEqual(both);
    expect(resolvedAuthor({ context: author })).toEqual(both);
    expect(resolvedAuthor({ context: author, canPublish: false })).toEqual({
      ...both,
      canPublish: false,
    });
    expect(resolvedAuthor(null)).toBeNull();
  });

  it('tells Studio whether the author may publish, and which features it can draft', async () => {
    const transport = stubTransport();
    transport.mockResolvedValueOnce(session()).mockResolvedValueOnce(Response.json(capabilities));
    const answer = await relay(async () => ({ context: author, canPublish: false }), {
      authoring: true,
      features: ['equipment-management'],
      blank: true,
    }).handle(get(), ['capabilities']);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({
      ...capabilities,
      instance: studioInstanceFor(author),
      canDraft: true,
      canPublish: false,
      authoring: { features: ['equipment-management'], blank: true, places: [] },
      preview: { data: 'synthetic' },
    });
  });

  it('refuses a publication request and a restore from a non-publisher before any exchange', async () => {
    const transport = stubTransport();
    const studio = relay(async () => ({ context: author, canPublish: false }));
    const requested = await studio.handle(post({ bindingDigest: digest }), [
      'offers',
      offer,
      'publication',
    ]);
    const restored = await studio.handle(
      post({ targetArtifactDigest: digest, expectedArtifactDigest: digest }),
      ['features', 'equipment-management', 'rollback'],
    );
    for (const response of [requested, restored]) {
      expect(response.status).toBe(403);
      // oxlint-disable-next-line no-await-in-loop -- two responses
      expect(await response.json()).toEqual({ code: 'studio_publisher_required' });
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it('re-checks on every publish: eligibility shown earlier does not carry over', async () => {
    const transport = stubTransport();
    const resolveAuthor = vi
      .fn<Resolve>()
      .mockResolvedValueOnce({ context: author, canPublish: true })
      .mockResolvedValueOnce({ context: author, canPublish: false });
    transport.mockResolvedValueOnce(session()).mockResolvedValueOnce(Response.json(capabilities));
    const studio = relay(resolveAuthor);
    const shown = await studio.handle(get(), ['capabilities']);
    expect(await shown.json()).toMatchObject({ canPublish: true });
    const requested = await studio.handle(post({ bindingDigest: digest }), [
      'offers',
      offer,
      'publication',
    ]);
    expect(requested.status).toBe(403);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('lets a publisher (the default) request publication, and a non-publisher read', async () => {
    const transport = stubTransport();
    transport
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(
        Response.json({ id: publication, state: 'awaiting_approval' }, { status: 201 }),
      );
    const requested = await relay(async () => author).handle(post({ bindingDigest: digest }), [
      'offers',
      offer,
      'publication',
    ]);
    expect(requested.status).toBe(201);
    expect(transport.mock.calls[1]?.[0]).toBe(
      `http://127.0.0.1:8000/api/v1/studio/offers/${offer}/publication`,
    );

    transport
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(Response.json({ features: [] }));
    const listed = await relay(async () => ({ context: author, canPublish: false })).handle(get(), [
      'features',
    ]);
    expect(listed.status).toBe(200);
  });
});

/** A publisher the host does not let draft. */
const publisher = async () => ({ context: author, canDraft: false });

describe('Studio drafter eligibility (canDraft)', () => {
  it('defaults to drafting and withholds it only on an explicit false', () => {
    expect(resolvedAuthor({ context: author, canDraft: false })).toEqual({
      context: author,
      canDraft: false,
      canPublish: true,
    });
  });

  it('tells Studio the author may not draft, with authoring still on in the host', async () => {
    const transport = stubTransport();
    transport.mockResolvedValueOnce(session()).mockResolvedValueOnce(Response.json(capabilities));
    const answer = await relay(publisher, { authoring: true, blank: true }).handle(get(), [
      'capabilities',
    ]);
    expect(await answer.json()).toMatchObject({
      canDraft: false,
      canPublish: true,
      authoring: { features: null, blank: true, places: [] },
    });
  });

  it('refuses every drafting request before any exchange, whatever the page showed', async () => {
    const transport = stubTransport();
    const studio = relay(publisher, { authoring: true, blank: true });
    const started = await studio.handle(post({ start: 'blank', name: 'Visits' }), [
      'authoring',
      'conversations',
    ]);
    const drafted = await studio.handle(
      new Request(`${origin}/api/eachform/studio`, {
        method: 'POST',
        headers: { origin, 'x-eachform-request': '1' },
      }),
      ['drafts'],
    );
    for (const response of [started, drafted]) {
      expect(response.status).toBe(403);
      // oxlint-disable-next-line no-await-in-loop -- two responses
      expect(await response.json()).toEqual({ code: 'studio_drafter_required' });
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it('lets a non-drafter publish', async () => {
    const transport = stubTransport();
    transport
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(
        Response.json({ id: publication, state: 'awaiting_approval' }, { status: 201 }),
      );
    const requested = await relay(publisher).handle(post({ bindingDigest: digest }), [
      'offers',
      offer,
      'publication',
    ]);
    expect(requested.status).toBe(201);
  });
});

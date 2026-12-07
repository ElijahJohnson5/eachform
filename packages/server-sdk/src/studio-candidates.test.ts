// Studio draft builds through the host relay (ADR-0024).
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TrustedContext } from './context.ts';
import type { AuthoringConversation, StudioAuthoring } from './studio-authoring.ts';
import { authoringOperation } from './studio-authoring.ts';
import { readCandidates } from './studio-candidates.ts';
import type { AuthoringCandidateBuild } from './studio-candidates.ts';
import { createStudioHandlers } from './studio.ts';

const origin = 'https://fieldops.test';
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const id = '01980000-0000-7000-8000-0000000000aa';
const buildId = '01980000-0000-7000-8000-0000000000bb';
const offerId = '01980000-0000-7000-8000-0000000000cc';
const author: TrustedContext = { tenantId: 'tenant-a', actor: { id: 'admin-a', roles: ['admin'] } };

const candidate = {
  id: '01980000-0000-7000-8000-0000000000dd',
  draftVersion: 1,
  planDigest: digest('e'),
  manifestDigest: digest('f'),
  state: 'ready',
  build: { id: buildId, state: 'succeeded' },
  artifactDigest: digest('9'),
  reportDigest: digest('8'),
  offer: offerId,
  code: null,
  reason: null,
  requestedAt: '2026-12-04T10:00:00Z',
  publication: null,
};

const stored = {
  id,
  tenant: 'tenant-a',
  feature: 'equipment-management',
  version: 2,
  state: 'previewing',
  base: {
    version: '1.0.0',
    artifactDigest: digest('a'),
    manifestDigest: digest('b'),
    installedAt: '2026-12-04T10:00:00Z',
    origin: { kind: 'provider' },
    plan: null,
    problem: null,
  },
  installed: {
    artifactDigest: digest('a'),
    version: '1.0.0',
    origin: { kind: 'provider' },
    cause: 'provider_installed',
  },
  pins: { catalog: digest('c'), contract: digest('d') },
  authorTurns: 1,
  maxAuthorTurns: 20,
  turns: [],
  draft: {
    version: 1,
    plan: {},
    planDigest: digest('e'),
    manifestDigest: digest('f'),
    briefDigest: digest('1'),
  },
  candidates: [],
};

const build: AuthoringCandidateBuild = {
  draftVersion: 1,
  planDigest: digest('e'),
  manifestDigest: digest('f'),
  baseArtifactDigest: digest('a'),
  catalogDigest: digest('c'),
  contractDigest: digest('d'),
  source: { protocol: 1, feature: 'equipment-management', files: {} },
  fixtures: { fixtures: 1, feature: 'equipment-management' },
};

function engine(): StudioAuthoring & { built: AuthoringConversation[] } {
  const built: AuthoringConversation[] = [];
  return {
    built,
    pins: { catalog: digest('c'), contract: digest('d') },
    view: (conversation) => ({ id: conversation.id, candidates: conversation.candidates.length }),
    respond: () => Promise.reject(new Error('no turns here')),
    prepareCandidate({ conversation, draftVersion }) {
      built.push(conversation);
      return draftVersion === 1
        ? { kind: 'build', build }
        : {
            kind: 'refuse',
            refusal: { code: 'stale_draft', message: 'The latest draft is draft 1.' },
          };
    },
  };
}

function relay(authoring: StudioAuthoring) {
  return createStudioHandlers({
    allowedOrigin: origin,
    controlPlane: { url: 'http://127.0.0.1:8000', brokerToken: 'efm_sb_private' },
    resolveAuthor: async () => author,
    authoring,
  });
}

function browser(body: unknown): Request {
  return new Request(`${origin}/api/eachform/studio`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-eachform-request': '1' },
    body: JSON.stringify(body),
  });
}

function transport(...responses: Response[]) {
  const stub = vi.fn<typeof fetch>();
  stub.mockResolvedValueOnce(Response.json({ token: 'efm_ss_private' }));
  for (const response of responses) stub.mockResolvedValueOnce(response);
  vi.stubGlobal('fetch', stub);
  return stub;
}

const segments = ['authoring', 'conversations', id, 'candidates'];

afterEach(() => vi.unstubAllGlobals());

describe('draft build operation', () => {
  it('is a POST on a conversation id', () => {
    expect(authoringOperation('POST', segments)).toEqual({ kind: 'candidate', id });
    expect(authoringOperation('GET', segments)).toBeUndefined();
    expect(
      authoringOperation('POST', ['authoring', 'conversations', 'x', 'candidates']),
    ).toBeUndefined();
  });

  it('reads the control plane builds strictly', () => {
    expect(readCandidates(undefined)).toEqual([]);
    expect(readCandidates([candidate])).toHaveLength(1);
    expect(readCandidates([{ ...candidate, state: 'approved' }])).toBeUndefined();
    expect(readCandidates([{ ...candidate, offer: 'offer-1' }])).toBeUndefined();
    expect(readCandidates([{ ...candidate, artifactDigest: 'sha256:x' }])).toBeUndefined();
  });
});

describe('Studio draft builds through the relay', () => {
  it('sends the engine build input on a fresh session and passes the status through', async () => {
    const stub = transport(
      Response.json(stored),
      Response.json({ token: 'efm_ss_second' }),
      Response.json({ ...stored, candidates: [candidate] }, { status: 201 }),
    );
    const authoring = engine();
    const response = await relay(authoring).handle(browser({ draftVersion: 1 }), segments);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id, candidates: 1 });
    expect(authoring.built.map((conversation) => conversation.id)).toEqual([id]);
    expect(stub.mock.calls[3]?.[0]).toBe(
      `http://127.0.0.1:8000/api/v1/studio/conversations/${id}/candidates`,
    );
    expect(new Headers(stub.mock.calls[3]?.[1]?.headers).get('authorization')).toBe(
      'Bearer efm_ss_second',
    );
    const body = stub.mock.calls[3]?.[1]?.body;
    expect(body instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(body)) : body).toEqual(
      build,
    );

    // The same draft again: the existing build (200).
    transport(
      Response.json(stored),
      Response.json({ token: 'efm_ss_third' }),
      Response.json({ ...stored, candidates: [candidate] }),
    );
    const again = await relay(engine()).handle(browser({ draftVersion: 1 }), segments);
    expect(again.status).toBe(200);
  });

  it('refuses before anything is sent when the engine refuses', async () => {
    const stub = transport(Response.json({ ...stored, draft: { ...stored.draft, version: 2 } }));
    const authoring = engine();
    const response = await relay(authoring).handle(browser({ draftVersion: 2 }), segments);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: 'stale_draft',
      message: 'The latest draft is draft 1.',
    });
    expect(authoring.built).toHaveLength(1);
    expect(stub).toHaveBeenCalledTimes(2);
  });

  it('builds only the saved draft the person saw: another or none is refused here', async () => {
    for (const [conversation, code] of [
      [{ ...stored, draft: { ...stored.draft, version: 2 } }, 'stale_draft'],
      [{ ...stored, draft: null }, 'no_draft'],
    ] as const) {
      const stub = transport(Response.json(conversation));
      const authoring = engine();
      // oxlint-disable-next-line no-await-in-loop -- one stubbed transport at a time
      const response = await relay(authoring).handle(browser({ draftVersion: 1 }), segments);
      expect(response.status).toBe(409);
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect(await response.json()).toMatchObject({ code });
      expect(authoring.built).toEqual([]);
      expect(stub).toHaveBeenCalledTimes(2);
    }
  });

  it('passes control-plane refusals and uniform 404s through', async () => {
    transport(
      Response.json(stored),
      Response.json({ token: 'efm_ss_second' }),
      Response.json(
        { code: 'stale_base', message: 'The installed revision changed.' },
        { status: 409 },
      ),
    );
    const refused = await relay(engine()).handle(browser({ draftVersion: 1 }), segments);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'stale_base' });

    transport(Response.json({ code: 'not_found' }, { status: 404 }));
    const foreign = await relay(engine()).handle(browser({ draftVersion: 1 }), segments);
    expect(foreign.status).toBe(404);
  });

  it('accepts only an exact draft version body', async () => {
    const statuses = await Promise.all(
      [{ draftVersion: 0 }, { draftVersion: 1, source: {} }, { draftVersion: '1' }, {}].map(
        async (body) => (await relay(engine()).handle(browser(body), segments)).status,
      ),
    );
    expect(statuses).toEqual([400, 400, 400, 400]);
  });

  it('treats malformed builds from the control plane as unavailable', async () => {
    transport(
      Response.json({ ...stored, candidates: [{ ...candidate, tenant: 'x', state: 'x' }] }),
    );
    const response = await relay(engine()).handle(browser({ draftVersion: 1 }), segments);
    expect(response.status).toBe(503);
  });
});

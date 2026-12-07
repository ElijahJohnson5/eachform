// Studio conversational authoring through the host relay (ADR-0023).
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TrustedContext } from './context.ts';
import type { AuthoringConversation, StudioAuthoring } from './studio-authoring.ts';
import { authoringOperation } from './studio-authoring.ts';
import { createStudioHandlers } from './studio.ts';

const origin = 'https://fieldops.test';
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const id = '01980000-0000-7000-8000-0000000000aa';
const author: TrustedContext = { tenantId: 'tenant-a', actor: { id: 'admin-a', roles: ['admin'] } };

const stored = {
  id,
  tenant: 'tenant-a',
  feature: 'equipment-management',
  version: 0,
  state: 'open',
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
  authorTurns: 0,
  maxAuthorTurns: 20,
  turns: [],
  draft: null,
};

function browser(method: string, body?: unknown): Request {
  return new Request(`${origin}/api/eachform/studio`, {
    method,
    headers: {
      ...(method === 'POST' ? { origin, 'content-type': 'application/json' } : {}),
      'x-eachform-request': '1',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function engine(): StudioAuthoring & { seen: AuthoringConversation[] } {
  const seen: AuthoringConversation[] = [];
  return {
    seen,
    pins: { catalog: digest('c'), contract: digest('d') },
    view(conversation) {
      seen.push(conversation);
      return { id: conversation.id, version: conversation.version };
    },
    respond({ conversation, message, expectedVersion }) {
      if (expectedVersion !== conversation.version) {
        return Promise.resolve({
          kind: 'refuse',
          refusal: { code: 'stale_draft', message: 'This conversation changed in another window.' },
        });
      }
      return Promise.resolve({
        kind: 'save',
        save: {
          expectedVersion,
          baseArtifactDigest: conversation.base.artifactDigest,
          state: 'clarifying',
          message: { text: message },
          reply: { kind: 'clarification', body: { question: 'Which role?' } },
          draft: null,
        },
      });
    },
    prepareCandidate: () => ({
      kind: 'refuse',
      refusal: { code: 'no_draft', message: 'This conversation has no draft to build yet.' },
    }),
  };
}

function relay(authoring?: StudioAuthoring) {
  return createStudioHandlers({
    allowedOrigin: origin,
    controlPlane: { url: 'http://127.0.0.1:8000', brokerToken: 'efm_sb_private' },
    resolveAuthor: async () => author,
    ...(authoring ? { authoring } : {}),
  });
}

function transport(...responses: Response[]) {
  const stub = vi.fn<typeof fetch>();
  stub.mockResolvedValueOnce(Response.json({ token: 'efm_ss_private' }));
  for (const response of responses) stub.mockResolvedValueOnce(response);
  vi.stubGlobal('fetch', stub);
  return stub;
}

const sent = (stub: ReturnType<typeof transport>, call: number): unknown => {
  const body = stub.mock.calls[call]?.[1]?.body;
  return body instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(body)) : undefined;
};

afterEach(() => vi.unstubAllGlobals());

describe('authoringOperation', () => {
  it('recognizes only its operations', () => {
    expect(authoringOperation('POST', ['authoring', 'conversations'])).toEqual({ kind: 'start' });
    expect(authoringOperation('GET', ['authoring', 'conversations', id])).toEqual({
      kind: 'show',
      id,
    });
    expect(authoringOperation('POST', ['authoring', 'conversations', id, 'turns'])).toEqual({
      kind: 'turn',
      id,
    });
    expect(authoringOperation('GET', ['authoring', 'conversations'])).toEqual({ kind: 'list' });
    expect(
      authoringOperation('POST', ['authoring', 'conversations', 'x', 'turns']),
    ).toBeUndefined();
    expect(
      authoringOperation('POST', ['authoring', 'conversations', id, 'publish']),
    ).toBeUndefined();
  });
});

describe('Studio authoring relay', () => {
  it('is not found when the host configures no engine', async () => {
    const response = await relay().handle(browser('POST', { feature: 'x' }), [
      'authoring',
      'conversations',
    ]);
    expect(response.status).toBe(404);
  });

  it('starts a conversation pinned to the engine digests', async () => {
    const stub = transport(Response.json(stored, { status: 201 }));
    const response = await relay(engine()).handle(
      browser('POST', { feature: 'equipment-management' }),
      ['authoring', 'conversations'],
    );
    expect(response.status).toBe(201);
    expect(stub.mock.calls[1]?.[0]).toBe('http://127.0.0.1:8000/api/v1/studio/conversations');
    expect(sent(stub, 1)).toEqual({
      feature: 'equipment-management',
      catalogDigest: digest('c'),
      contractDigest: digest('d'),
    });
  });

  it('runs a turn and saves it, on a fresh single-use session, with the version the browser saw', async () => {
    const stub = transport(
      Response.json(stored),
      Response.json({ token: 'efm_ss_second' }),
      Response.json({ ...stored, version: 1, state: 'clarifying' }, { status: 201 }),
    );
    const response = await relay(engine()).handle(
      browser('POST', { message: 'A page for shop leads', expectedVersion: 0 }),
      ['authoring', 'conversations', id, 'turns'],
    );
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id, version: 1 });
    expect(stub.mock.calls[2]?.[0]).toBe('http://127.0.0.1:8000/api/v1/studio/sessions');
    expect(stub.mock.calls[3]?.[0]).toBe(
      `http://127.0.0.1:8000/api/v1/studio/conversations/${id}/turns`,
    );
    expect(new Headers(stub.mock.calls[1]?.[1]?.headers).get('authorization')).toBe(
      'Bearer efm_ss_private',
    );
    expect(new Headers(stub.mock.calls[3]?.[1]?.headers).get('authorization')).toBe(
      'Bearer efm_ss_second',
    );
    // The relay names the turn: the control plane records each saved turn under its id.
    expect(sent(stub, 3)).toMatchObject({
      expectedVersion: 0,
      baseArtifactDigest: digest('a'),
      turnId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
    });
  });

  it('refuses a stale draft without saving', async () => {
    const stub = transport(Response.json({ ...stored, version: 2 }));
    const response = await relay(engine()).handle(
      browser('POST', { message: 'hello', expectedVersion: 1 }),
      ['authoring', 'conversations', id, 'turns'],
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'stale_draft' });
    expect(stub).toHaveBeenCalledTimes(2);
  });

  it('passes control-plane refusals through and hides other tenants', async () => {
    transport(
      Response.json(
        { code: 'stale_base', message: 'The installed revision changed.' },
        { status: 409 },
      ),
    );
    const refused = await relay(engine()).handle(browser('GET'), [
      'authoring',
      'conversations',
      id,
    ]);
    expect(refused.status).toBe(409);

    transport(Response.json({ code: 'not_found' }, { status: 404 }));
    const missing = await relay(engine()).handle(browser('GET'), [
      'authoring',
      'conversations',
      id,
    ]);
    expect(missing.status).toBe(404);

    // A control plane answering with another tenant's conversation is a failure, not data.
    const authoring = engine();
    transport(Response.json({ ...stored, tenant: 'tenant-b' }));
    const foreign = await relay(authoring).handle(browser('GET'), [
      'authoring',
      'conversations',
      id,
    ]);
    expect(foreign.status).toBe(503);
    expect(authoring.seen).toEqual([]);
  });

  it('refuses bodies with extra members or long messages', async () => {
    const responses = await Promise.all(
      [
        { message: 'hi', expectedVersion: 0, tenant: 'tenant-b' },
        { message: 'x'.repeat(2001), expectedVersion: 0 },
        { message: '   ', expectedVersion: 0 },
      ].map((body) =>
        relay(engine()).handle(browser('POST', body), ['authoring', 'conversations', id, 'turns']),
      ),
    );
    expect(responses.map((response) => response.status)).toEqual([400, 400, 400]);
  });
});

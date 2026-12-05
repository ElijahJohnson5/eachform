// New features from blank through the Studio relay (ADR-0030).
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TrustedContext } from './context.ts';
import { BLANK_BASE } from './studio-authoring.ts';
import type { AuthoringConversation, StudioAuthoring } from './studio-authoring.ts';
import { createStudioHandlers } from './studio.ts';

const origin = 'https://fieldops.test';
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const id = '01980000-0000-7000-8000-0000000000bb';
const feature = 'studio-tenant-01980000000070008000000000000abc';
const author: TrustedContext = { tenantId: 'tenant-a', actor: { id: 'admin-a', roles: ['admin'] } };

const blank = {
  id,
  tenant: 'tenant-a',
  feature,
  version: 0,
  state: 'open',
  start: 'blank',
  name: 'Loaner tools',
  owner: 'tenant',
  fixtures: { fixtures: 1, feature, pageContext: {}, resources: {}, records: {}, samples: [] },
  base: null,
  installed: null,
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
      return { id: conversation.id };
    },
    respond: ({ conversation, message, expectedVersion }) =>
      Promise.resolve({
        kind: 'save',
        save: {
          expectedVersion,
          // An engine may echo the placeholder; the relay sends no base for a new feature.
          baseArtifactDigest: conversation.base.artifactDigest,
          state: 'clarifying',
          message: { text: message },
          reply: { kind: 'clarification', body: { question: 'Who uses it?' } },
          draft: null,
        },
      }),
    prepareCandidate: () => ({
      kind: 'refuse',
      refusal: { code: 'no_draft', message: 'Nothing to build yet.' },
    }),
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

describe('starting something new', () => {
  it('asks the control plane for a new feature, named or not, and reads it from nothing', async () => {
    const authoring = engine();
    const stub = transport(Response.json(blank, { status: 201 }));
    const response = await relay(authoring).handle(
      browser('POST', { start: 'blank', name: 'Loaner tools' }),
      ['authoring', 'conversations'],
    );
    expect(response.status).toBe(201);
    expect(sent(stub, 1)).toEqual({
      start: 'blank',
      name: 'Loaner tools',
      catalogDigest: digest('c'),
      contractDigest: digest('d'),
    });
    expect(authoring.seen[0]).toMatchObject({
      start: 'blank',
      name: 'Loaner tools',
      owner: 'tenant',
      base: BLANK_BASE,
      installed: null,
      fixtures: { feature },
    });

    const unnamed = transport(Response.json(blank, { status: 201 }));
    await relay(engine()).handle(browser('POST', { start: 'blank' }), [
      'authoring',
      'conversations',
    ]);
    expect(sent(unnamed, 1)).toEqual({
      start: 'blank',
      catalogDigest: digest('c'),
      contractDigest: digest('d'),
    });
  });

  it('takes nothing else from the browser: no tenant, no feature identity, no other start', async () => {
    const stub = transport();
    const responses = await Promise.all(
      [
        { start: 'blank', tenant: 'tenant-b' },
        { start: 'blank', feature },
        { start: 'blank', name: '' },
        { start: 'blank', name: 'x'.repeat(201) },
        { start: 'template' },
      ].map((body) =>
        relay(engine()).handle(browser('POST', body), ['authoring', 'conversations']),
      ),
    );
    expect(responses.map((response) => response.status)).toEqual([400, 400, 400, 400, 400]);
    expect(stub).not.toHaveBeenCalled();
  });

  it('treats an inconsistent new-feature conversation as a failure, not data', async () => {
    for (const body of [
      { ...blank, owner: 'provider' },
      { ...blank, base: { version: '1.0.0' } },
      { ...blank, name: 7 },
      { ...blank, fixtures: [] },
    ]) {
      const authoring = engine();
      transport(Response.json(body));
      // oxlint-disable-next-line no-await-in-loop -- each case stubs the control plane in turn
      const response = await relay(authoring).handle(browser('GET'), [
        'authoring',
        'conversations',
        id,
      ]);
      expect(response.status).toBe(503);
      expect(authoring.seen).toEqual([]);
    }
  });

  it('saves a new feature’s turn without a base', async () => {
    const stub = transport(
      Response.json(blank),
      Response.json({ token: 'efm_ss_second' }),
      Response.json({ ...blank, version: 1, state: 'clarifying' }, { status: 201 }),
    );
    const response = await relay(engine()).handle(
      browser('POST', { message: 'We need a way to track loaner tools', expectedVersion: 0 }),
      ['authoring', 'conversations', id, 'turns'],
    );
    expect(response.status).toBe(201);
    expect(sent(stub, 3)).toMatchObject({ expectedVersion: 0, baseArtifactDigest: null });
  });
});

describe('renaming a feature the tenant made', () => {
  it('relays only the name, for the named feature', async () => {
    const stub = transport(Response.json({ feature, name: 'Tool loans' }));
    const response = await relay(engine()).handle(browser('POST', { name: 'Tool loans' }), [
      'features',
      feature,
      'name',
    ]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ feature, name: 'Tool loans' });
    expect(stub.mock.calls[1]?.[0]).toBe(
      `http://127.0.0.1:8000/api/v1/studio/features/${feature}/name`,
    );
    expect(sent(stub, 1)).toEqual({ name: 'Tool loans' });

    const refused = transport();
    const extra = await relay(engine()).handle(
      browser('POST', { name: 'Tool loans', tenant: 'tenant-b' }),
      ['features', feature, 'name'],
    );
    expect(extra.status).toBe(400);
    expect(refused).not.toHaveBeenCalled();
  });
});

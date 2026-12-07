// Publishers ship what drafters saved (D8, DF-8d): saved drafts are read by drafters and
// publishers, a build of one is publishing, and everything that changes a draft is drafting.
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TrustedContext } from './context.ts';
import { authoringNeed } from './studio-authoring-relay.ts';
import type { StudioAuthoring } from './studio-authoring.ts';
import { readSavedDrafts } from './studio-saved-drafts.ts';
import { createStudioHandlers } from './studio.ts';

const origin = 'https://fieldops.test';
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const id = '01980000-0000-7000-8000-0000000000aa';
const turnId = '01980000-0000-7000-8000-0000000000ab';
const context: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'admin-a', roles: ['admin'] },
};

const saved = {
  conversation: id,
  feature: 'equipment-management',
  name: null,
  draftVersion: 2,
  savedAt: '2026-12-06T09:30:00.123456Z',
  yours: false,
};

const stored = {
  id,
  tenant: 'tenant-a',
  feature: 'equipment-management',
  version: 3,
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
    version: 2,
    plan: {},
    planDigest: digest('e'),
    manifestDigest: digest('f'),
    briefDigest: digest('1'),
  },
  candidates: [],
};

const engine: StudioAuthoring = {
  pins: { catalog: digest('c'), contract: digest('d') },
  view: (conversation) => ({ id: conversation.id, draft: conversation.draft?.version ?? null }),
  respond: () => Promise.reject(new Error('no turns here')),
  prepareCandidate: ({ draftVersion }) => ({
    kind: 'build',
    build: {
      draftVersion,
      planDigest: digest('e'),
      manifestDigest: digest('f'),
      baseArtifactDigest: digest('a'),
      catalogDigest: digest('c'),
      contractDigest: digest('d'),
      source: { protocol: 1, feature: 'equipment-management', files: {} },
      fixtures: { fixtures: 1, feature: 'equipment-management' },
    },
  }),
};

function relay(canDraft: boolean, canPublish: boolean) {
  return createStudioHandlers({
    allowedOrigin: origin,
    controlPlane: { url: 'http://127.0.0.1:8000', brokerToken: 'efm_sb_private' },
    resolveAuthor: async () => ({ context, canDraft, canPublish }),
    authoring: engine,
  });
}

function browser(method: 'GET' | 'POST', body?: unknown): Request {
  return new Request(`${origin}/api/eachform/studio`, {
    method,
    headers: {
      origin,
      'x-eachform-request': '1',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function transport(...responses: Response[]) {
  const stub = vi.fn<typeof fetch>();
  for (const response of responses) stub.mockResolvedValueOnce(response);
  vi.stubGlobal('fetch', stub);
  return stub;
}

const session = (n: number) => Response.json({ token: `efm_ss_${n}` });
const conversations = ['authoring', 'conversations'];
const conversation = [...conversations, id];

afterEach(() => vi.unstubAllGlobals());

describe('what each authoring operation needs', () => {
  it('reads for drafters and publishers, builds for publishers, drafts for drafters', () => {
    expect(authoringNeed({ kind: 'list' })).toBe('reader');
    expect(authoringNeed({ kind: 'show', id })).toBe('reader');
    expect(authoringNeed({ kind: 'preview', id })).toBe('reader');
    expect(authoringNeed({ kind: 'candidate', id })).toBe('publisher');
    for (const kind of ['turn', 'edit'] as const)
      expect(authoringNeed({ kind, id })).toBe('drafter');
    for (const kind of ['turnStatus', 'turnEvents', 'turnStop'] as const) {
      expect(authoringNeed({ kind, id, turnId })).toBe('drafter');
    }
    expect(authoringNeed({ kind: 'start' })).toBe('drafter');
  });

  it('reads the saved drafts strictly, for the host tenant only', () => {
    expect(readSavedDrafts({ tenant: 'tenant-a', drafts: [saved] }, context)).toEqual({
      drafts: [saved],
    });
    expect(readSavedDrafts({ tenant: 'tenant-b', drafts: [saved] }, context)).toBeUndefined();
    for (const bad of [
      { draftVersion: 0 },
      { yours: 'no' },
      { savedAt: 'yesterday' },
      { feature: 'Not A Slug' },
      { conversation: 'c1' },
      { name: '' },
    ]) {
      expect(
        readSavedDrafts({ tenant: 'tenant-a', drafts: [{ ...saved, ...bad }] }, context),
      ).toBeUndefined();
    }
    // Members the relay does not know are not passed on.
    expect(
      readSavedDrafts({ tenant: 'tenant-a', drafts: [{ ...saved, actor: 'x' }] }, context),
    ).toEqual({ drafts: [saved] });
  });
});

describe('a publisher who may not draft', () => {
  it('lists saved drafts, opens one and builds exactly that draft', async () => {
    const stub = transport(
      session(1),
      Response.json({ tenant: 'tenant-a', drafts: [saved] }),
      session(2),
      Response.json(stored),
      session(3),
      Response.json(stored),
      session(4),
      Response.json({ ...stored, candidates: [] }, { status: 201 }),
    );
    const studio = relay(false, true);
    const listed = await studio.handle(browser('GET'), conversations);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ drafts: [saved] });
    expect(stub.mock.calls[1]?.[0]).toBe('http://127.0.0.1:8000/api/v1/studio/conversations');

    const shown = await studio.handle(browser('GET'), conversation);
    expect(shown.status).toBe(200);
    expect(await shown.json()).toEqual({ id, draft: 2 });

    const built = await studio.handle(browser('POST', { draftVersion: 2 }), [
      ...conversation,
      'candidates',
    ]);
    expect(built.status).toBe(201);
    expect(stub.mock.calls[7]?.[0]).toBe(
      `http://127.0.0.1:8000/api/v1/studio/conversations/${id}/candidates`,
    );
  });

  it('a list for another tenant is unavailable', async () => {
    transport(session(1), Response.json({ tenant: 'tenant-b', drafts: [] }));
    const listed = await relay(false, true).handle(browser('GET'), conversations);
    expect(listed.status).toBe(503);
  });

  it('may not start, continue, edit or follow a conversation: no session is opened', async () => {
    const stub = transport();
    const studio = relay(false, true);
    const refused = await Promise.all([
      studio.handle(browser('POST', { feature: 'equipment-management' }), conversations),
      studio.handle(browser('POST', { message: 'More', expectedVersion: 3 }), [
        ...conversation,
        'turns',
      ]),
      studio.handle(browser('POST', { turnId, expectedVersion: 3, ops: { kind: 'x' } }), [
        ...conversation,
        'ops',
      ]),
      studio.handle(browser('GET'), [...conversation, 'turns', turnId]),
      studio.handle(browser('POST'), [...conversation, 'turns', turnId, 'stop']),
    ]);
    for (const response of refused) {
      expect(response.status).toBe(403);
      // oxlint-disable-next-line no-await-in-loop -- reading answers already settled
      expect(await response.json()).toEqual({ code: 'studio_drafter_required' });
    }
    expect(stub).not.toHaveBeenCalled();
  });
});

describe('a drafter who may not publish', () => {
  it('reads saved drafts but may not build one for publishing', async () => {
    const stub = transport(session(1), Response.json({ tenant: 'tenant-a', drafts: [] }));
    const studio = relay(true, false);
    const listed = await studio.handle(browser('GET'), conversations);
    expect(await listed.json()).toEqual({ drafts: [] });
    const built = await studio.handle(browser('POST', { draftVersion: 2 }), [
      ...conversation,
      'candidates',
    ]);
    expect(built.status).toBe(403);
    expect(await built.json()).toEqual({ code: 'studio_publisher_required' });
    expect(stub).toHaveBeenCalledTimes(2);
  });
});

describe('an author who may neither draft nor publish', () => {
  it('reads no draft', async () => {
    const stub = transport();
    const studio = relay(false, false);
    for (const segments of [conversations, conversation]) {
      // oxlint-disable-next-line no-await-in-loop -- one request at a time
      const response = await studio.handle(browser('GET'), segments);
      expect(response.status).toBe(403);
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect(await response.json()).toEqual({ code: 'studio_publisher_required' });
    }
    expect(stub).not.toHaveBeenCalled();
  });
});

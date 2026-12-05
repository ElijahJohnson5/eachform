// Studio turns with browser-made ids through the relay (E3-b): leased, streamed as SSE,
// reattached after a dropped connection, stopped, rebased once, and direct edits with undo.
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TrustedContext } from './context.ts';
import type { AuthoringSave, StudioAuthoring } from './studio-authoring.ts';
import { authoringOperation } from './studio-authoring.ts';
import { createStudioHandlers } from './studio.ts';

const origin = 'https://fieldops.test';
const cp = 'http://127.0.0.1:8000/api/v1/studio/';
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const id = '01980000-0000-7000-8000-0000000000aa';
const turnId = '5f0c6a2e-1b3d-4c5e-8f9a-0b1c2d3e4f50';
const undone = '5f0c6a2e-1b3d-4c5e-8f9a-0b1c2d3e4f51';
const author: TrustedContext = { tenantId: 'tenant-a', actor: { id: 'admin-a', roles: ['admin'] } };

const stored = (version: number) => ({
  id,
  tenant: 'tenant-a',
  feature: 'equipment-management',
  version,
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
});

const turnView = (status: string, extra: object = {}) => ({
  turnId,
  kind: 'model',
  status,
  failure: null,
  version: null,
  leaseExpiresAt: null,
  changes: [],
  undoes: null,
  inverse: null,
  ...extra,
});

function browser(method: string, body?: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${origin}/api/eachform/studio`, {
    method,
    headers: {
      ...(method === 'POST' ? { origin, 'content-type': 'application/json' } : {}),
      'x-eachform-request': '1',
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const save = (expectedVersion: number): AuthoringSave => ({
  expectedVersion,
  baseArtifactDigest: digest('a'),
  state: 'previewing',
  message: { text: 'Add an asset tag' },
  reply: { kind: 'draft', body: { summary: 'Added a field.' } },
  draft: null,
  turn: {
    kind: 'model',
    batches: [],
    inverse: null,
    changes: ['Added field “Asset tag”'],
    undoes: null,
  },
});

type Gate = { release: () => void; wait: Promise<void> };
function gate(): Gate {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { release: resolve, wait: promise };
}

function engine(options: { hold?: Gate } = {}) {
  const edits: unknown[] = [];
  const authoring: StudioAuthoring = {
    pins: { catalog: digest('c'), contract: digest('d') },
    view: (conversation) => ({ id: conversation.id, version: conversation.version }),
    async respond({ expectedVersion, signal, onEvent }) {
      onEvent?.({ kind: 'status', text: 'Looking at the catalog' });
      onEvent?.({
        kind: 'ops',
        lines: ['Added field “Asset tag”'],
        planDigest: digest('e'),
        preview: { pages: [] },
      });
      if (options.hold) {
        await Promise.race([
          options.hold.wait,
          new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(new Error('aborted'))),
          ),
        ]);
      }
      return { kind: 'save', save: save(expectedVersion) };
    },
    edit({ expectedVersion, edit }) {
      edits.push(edit);
      return {
        kind: 'save',
        save: {
          ...save(expectedVersion),
          message: null,
          reply: { kind: 'edit', body: { text: 'You renamed a field' } },
          turn: { kind: 'edit', batches: [], inverse: null, changes: ['Renamed'], undoes: null },
        },
      };
    },
    rebase: ({ conversation, save: lost }) => ({
      kind: 'save',
      save: { ...lost, expectedVersion: conversation.version },
    }),
    prepareCandidate: () => ({
      kind: 'refuse',
      refusal: { code: 'no_draft', message: 'No draft.' },
    }),
  };
  return { authoring, edits };
}

/** A control plane keyed by method and path; records what was sent. */
function controlPlane(routes: Record<string, () => Response>) {
  const calls: { key: string; body: unknown }[] = [];
  const stub = vi.fn<typeof fetch>(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const key = `${init?.method ?? 'GET'} ${url.slice(cp.length)}`;
    const raw = init?.body;
    calls.push({
      key,
      body: raw instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(raw)) : undefined,
    });
    if (key === 'POST sessions') return Response.json({ token: `efm_ss_${calls.length}` });
    const route = routes[key];
    return route ? route() : Response.json({ code: 'not_found' }, { status: 404 });
  });
  vi.stubGlobal('fetch', stub);
  return calls;
}

function relay(authoring: StudioAuthoring) {
  return createStudioHandlers({
    allowedOrigin: origin,
    controlPlane: { url: 'http://127.0.0.1:8000', brokerToken: 'efm_sb_private' },
    resolveAuthor: async () => author,
    authoring,
  });
}

/** The SSE events of a finished stream. */
async function events(response: Response): Promise<{ id: number; name: string; data: unknown }[]> {
  const text = await response.text();
  return text
    .split('\n\n')
    .filter((block) => block.startsWith('id:'))
    .map((block) => {
      const fields = Object.fromEntries(
        block
          .split('\n')
          .map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 2)]),
      );
      return {
        id: Number(fields['id']),
        name: fields['event'] ?? '',
        data: JSON.parse(fields['data'] ?? 'null'),
      };
    });
}

const turnPath = ['authoring', 'conversations', id, 'turns'];
const sse = { accept: 'text/event-stream' };

afterEach(() => vi.unstubAllGlobals());

describe('turn operations', () => {
  it('recognizes status, events, stop and edits, and nothing else under a turn', () => {
    const base = ['authoring', 'conversations', id];
    expect(authoringOperation('GET', [...base, 'turns', turnId])).toEqual({
      kind: 'turnStatus',
      id,
      turnId,
    });
    expect(authoringOperation('GET', [...base, 'turns', turnId, 'events'])).toEqual({
      kind: 'turnEvents',
      id,
      turnId,
    });
    expect(authoringOperation('POST', [...base, 'turns', turnId, 'stop'])).toEqual({
      kind: 'turnStop',
      id,
      turnId,
    });
    expect(authoringOperation('POST', [...base, 'ops'])).toEqual({ kind: 'edit', id });
    expect(authoringOperation('POST', [...base, 'turns', 'nope', 'stop'])).toBeUndefined();
    expect(authoringOperation('POST', [...base, 'turns', turnId, 'events'])).toBeUndefined();
    expect(authoringOperation('GET', [...base, 'turns', turnId, 'stop'])).toBeUndefined();
  });
});

describe('streamed turns', () => {
  it('leases the turn, streams its changes, and saves it with its id', async () => {
    const calls = controlPlane({
      [`GET conversations/${id}`]: () => Response.json(stored(0)),
      [`POST conversations/${id}/turns/${turnId}/lease`]: () => Response.json(turnView('running')),
      [`POST conversations/${id}/turns`]: () => Response.json(stored(1), { status: 201 }),
    });
    const response = await relay(engine().authoring).handle(
      browser('POST', { message: 'Add an asset tag', expectedVersion: 0, turnId }, sse),
      turnPath,
    );
    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    const got = await events(response);
    expect(got.map((event) => event.name)).toEqual(['status', 'status', 'ops', 'status', 'saved']);
    expect(got[2]?.data).toEqual({
      turnId,
      lines: ['Added field “Asset tag”'],
      planDigest: digest('e'),
      preview: { pages: [] },
    });
    expect(got[4]?.data).toEqual({ turnId, view: { id, version: 1 } });
    expect(calls.find((call) => call.key === `POST conversations/${id}/turns`)?.body).toMatchObject(
      {
        turnId,
        expectedVersion: 0,
      },
    );
    expect(calls.find((call) => call.key.endsWith('/lease'))?.body).toEqual({ kind: 'model' });
  });

  it('refuses a turn the control plane will not lease, before any model call', async () => {
    controlPlane({
      [`GET conversations/${id}`]: () => Response.json(stored(0)),
      [`POST conversations/${id}/turns/${turnId}/lease`]: () =>
        Response.json(
          { code: 'turn_running', message: 'Studio is already working.' },
          { status: 409 },
        ),
    });
    const response = await relay(engine().authoring).handle(
      browser('POST', { message: 'Add an asset tag', expectedVersion: 0, turnId }, sse),
      turnPath,
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'turn_running' });
  });

  it('keeps running when the browser drops, and replays its events to a reattaching browser', async () => {
    const hold = gate();
    const calls = controlPlane({
      [`GET conversations/${id}`]: () => Response.json(stored(0)),
      [`POST conversations/${id}/turns/${turnId}/lease`]: () => Response.json(turnView('running')),
      [`POST conversations/${id}/turns`]: () => Response.json(stored(1), { status: 201 }),
      [`GET conversations/${id}/turns/${turnId}`]: () =>
        Response.json(turnView('saved', { version: 1 })),
    });
    const handlers = relay(engine({ hold }).authoring);
    const first = await handlers.handle(
      browser('POST', { message: 'Add an asset tag', expectedVersion: 0, turnId }, sse),
      turnPath,
    );
    await first.body?.cancel();
    hold.release();
    await vi.waitFor(() =>
      expect(calls.some((call) => call.key === `POST conversations/${id}/turns`)).toBe(true),
    );

    const again = await handlers.handle(browser('GET', undefined, { 'last-event-id': '2' }), [
      ...turnPath,
      turnId,
      'events',
    ]);
    const replayed = await events(again);
    expect(replayed.map((event) => event.id)).toEqual([3, 4, 5]);
    expect(replayed.at(-1)?.name).toBe('saved');

    const status = await handlers.handle(browser('GET'), [...turnPath, turnId]);
    expect(await status.json()).toEqual({
      turnId,
      kind: 'model',
      status: 'saved',
      failure: null,
      version: 1,
      streaming: false,
    });
    // Another host (no events here) answers 404: the browser asks where the turn is instead.
    const elsewhere = await relay(engine().authoring).handle(browser('GET'), [
      ...turnPath,
      turnId,
      'events',
    ]);
    expect(elsewhere.status).toBe(404);
  });

  it('stops a turn on the control plane first and saves nothing', async () => {
    const hold = gate();
    const calls = controlPlane({
      [`GET conversations/${id}`]: () => Response.json(stored(0)),
      [`POST conversations/${id}/turns/${turnId}/lease`]: () => Response.json(turnView('running')),
      [`POST conversations/${id}/turns/${turnId}/cancellation`]: () =>
        Response.json(turnView('failed', { failure: 'stopped' })),
    });
    const handlers = relay(engine({ hold }).authoring);
    const streaming = await handlers.handle(
      browser('POST', { message: 'Add an asset tag', expectedVersion: 0, turnId }, sse),
      turnPath,
    );
    const stopped = await handlers.handle(browser('POST'), [...turnPath, turnId, 'stop']);
    expect(await stopped.json()).toEqual({ turnId, status: 'failed', failure: 'stopped' });
    const got = await events(streaming);
    expect(got.at(-1)).toMatchObject({ name: 'error', data: { turnId, code: 'stopped' } });
    expect(calls.some((call) => call.key === `POST conversations/${id}/turns`)).toBe(false);
  });

  it('rebases once when the draft moved meanwhile', async () => {
    let saves = 0;
    let loads = 0;
    const calls = controlPlane({
      [`GET conversations/${id}`]: () => Response.json(stored(loads++ === 0 ? 0 : 1)),
      [`POST conversations/${id}/turns/${turnId}/lease`]: () => Response.json(turnView('running')),
      [`POST conversations/${id}/turns`]: () =>
        saves++ === 0
          ? Response.json({ code: 'stale_draft', message: 'The draft changed.' }, { status: 409 })
          : Response.json(stored(2), { status: 201 }),
    });
    const response = await relay(engine().authoring).handle(
      browser('POST', { message: 'Add an asset tag', expectedVersion: 0, turnId }),
      turnPath,
    );
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id, version: 2 });
    const posted = calls.filter((call) => call.key === `POST conversations/${id}/turns`);
    expect(posted.map((call) => call.body)).toMatchObject([
      { expectedVersion: 0 },
      { expectedVersion: 1 },
    ]);
  });
});

describe('direct edits', () => {
  it('applies an edit without a model call and saves it with its id', async () => {
    const { authoring, edits } = engine();
    const calls = controlPlane({
      [`GET conversations/${id}`]: () => Response.json(stored(1)),
      [`POST conversations/${id}/turns`]: () => Response.json(stored(2), { status: 201 }),
    });
    const ops = {
      opsVersion: 1,
      ops: [{ op: 'setFieldLabel', collection: 'c', field: 'f', label: 'Tag' }],
    };
    const response = await relay(authoring).handle(
      browser('POST', { turnId, expectedVersion: 1, ops }),
      ['authoring', 'conversations', id, 'ops'],
    );
    expect(response.status).toBe(201);
    expect(edits).toEqual([{ ops }]);
    expect(calls.at(-1)?.body).toMatchObject({ turnId, message: null, reply: { kind: 'edit' } });
  });

  it('undoes a saved turn with the inverse the control plane stored', async () => {
    const { authoring, edits } = engine();
    const inverse = [{ opsVersion: 1, ops: [{ op: 'removeField', collection: 'c', field: 'f' }] }];
    controlPlane({
      [`GET conversations/${id}`]: () => Response.json(stored(2)),
      [`GET conversations/${id}/turns/${undone}`]: () =>
        Response.json({
          ...turnView('saved', { version: 2, inverse, changes: ['Added field “Tag”'] }),
          turnId: undone,
        }),
      [`POST conversations/${id}/turns`]: () => Response.json(stored(3), { status: 201 }),
    });
    const response = await relay(authoring).handle(
      browser('POST', { turnId, expectedVersion: 2, undo: { turnId: undone } }),
      ['authoring', 'conversations', id, 'ops'],
    );
    expect(response.status).toBe(201);
    expect(edits).toEqual([{ undo: { turnId: undone, inverse, changes: ['Added field “Tag”'] } }]);
  });

  it('refuses malformed edits and an undo of a turn that cannot be undone', async () => {
    controlPlane({
      [`GET conversations/${id}`]: () => Response.json(stored(2)),
      [`GET conversations/${id}/turns/${undone}`]: () =>
        Response.json({ ...turnView('failed', { failure: 'stopped' }), turnId: undone }),
    });
    const path = ['authoring', 'conversations', id, 'ops'];
    const bad = await Promise.all(
      [
        { turnId, expectedVersion: 2 },
        { turnId: 'x', expectedVersion: 2, ops: {} },
        { turnId, expectedVersion: 2, ops: [] },
        { turnId, expectedVersion: 2, ops: {}, tenant: 'tenant-b' },
        { turnId, expectedVersion: 2, undo: { turnId } },
      ].map((body) => relay(engine().authoring).handle(browser('POST', body), path)),
    );
    expect(bad.map((response) => response.status)).toEqual([400, 400, 400, 400, 400]);
    const refused = await relay(engine().authoring).handle(
      browser('POST', { turnId, expectedVersion: 2, undo: { turnId: undone } }),
      path,
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'undo_unavailable' });
  });

  it('reports an unknown turn as missing', async () => {
    controlPlane({});
    const response = await relay(engine().authoring).handle(browser('GET'), [...turnPath, turnId]);
    expect(await response.json()).toEqual({ turnId, status: 'missing', streaming: false });
  });
});

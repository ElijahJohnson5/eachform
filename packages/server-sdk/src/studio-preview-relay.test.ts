/**
 * `POST authoring/conversations/<id>/preview` through the relay (E4, ADR-0030): the policy
 * decides whether live previews happen at all, the browser names only a page of its own draft,
 * and the live data goes to the browser only: the control plane gets two body-less GETs.
 */
import type { UiTree } from '@eachform/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TrustedContext } from './context.ts';
import type { StudioAuthoring } from './studio-authoring.ts';
import { authoringOperation } from './studio-authoring.ts';
import type { StudioPreviewRequest, StudioPreviewResult } from './studio-preview.ts';
import { createTurnStreams } from './studio-turn-stream.ts';
import { createStudioHandlers } from './studio.ts';

const origin = 'https://fieldops.test';
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const id = '01980000-0000-7000-8000-0000000000aa';
const author: TrustedContext = { tenantId: 'tenant-a', actor: { id: 'admin-a', roles: ['admin'] } };
const LIVE = 'Roof inverter swap at 12 Elm';
const STORAGE = { protocol: 1, collections: { toolLoans: { version: 1 } } };
const TREE: UiTree = { protocol: 1, data: {}, root: { type: 'text', value: 'x' } };
/** The same tree as the engine's JSON view carries it. */
const TREE_JSON = { protocol: 1, data: {}, root: { type: 'text', value: 'x' } };

const stored = {
  id,
  tenant: 'tenant-a',
  feature: 'loaner-tools',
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
    version: 2,
    plan: { pages: { 'job-tool-loans': { surface: 'custom.page' } } },
    planDigest: digest('e'),
    manifestDigest: digest('f'),
    briefDigest: digest('1'),
  },
  candidates: [],
};

const engine: StudioAuthoring = {
  pins: { catalog: digest('c'), contract: digest('d') },
  view: () => ({
    conversation: { id, current: true },
    installed: { preview: { feature: 'loaner-tools', pages: [], storage: STORAGE } },
    draft: {
      preview: {
        feature: 'loaner-tools',
        pages: [
          {
            id: 'job-tool-loans',
            slug: 'job-tool-loans',
            title: 'Tools on loan',
            audience: null,
            tree: TREE_JSON,
          },
        ],
      },
    },
  }),
  respond: () => Promise.reject(new Error('not in this test')),
  prepareCandidate: () => ({ kind: 'refuse', refusal: { code: 'no_draft', message: 'No.' } }),
};

const OK: StudioPreviewResult = {
  kind: 'ok',
  page: {
    slug: 'job-tool-loans',
    title: 'Tools on loan',
    panel: {
      feature: 'loaner-tools',
      panelId: 'job-tool-loans',
      diagnosticId: '0'.repeat(32),
      tree: TREE,
      data: { job: { title: LIVE } },
    },
  },
};

type Preview = (input: StudioPreviewRequest) => Promise<StudioPreviewResult>;
const urlOf = (url: unknown): string =>
  url instanceof Request
    ? url.url
    : url instanceof URL
      ? url.href
      : typeof url === 'string'
        ? url
        : '';

function relay(preview?: Preview) {
  return createStudioHandlers({
    allowedOrigin: origin,
    controlPlane: { url: 'http://127.0.0.1:8000', brokerToken: 'efm_sb_private' },
    resolveAuthor: async () => author,
    authoring: engine,
    ...(preview ? { preview } : {}),
  });
}

function post(body: unknown): Request {
  return new Request(`${origin}/api/eachform/studio/authoring/conversations/${id}/preview`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-eachform-request': '1' },
    body: JSON.stringify(body),
  });
}

const SEGMENTS = ['authoring', 'conversations', id, 'preview'];
const BODY = { source: 'draft', slug: 'job-tool-loans', pageContext: { jobId: 'job_1' } };

/** The control plane: session exchanges, capabilities with `policy`, the conversation. */
function controlPlane(policy: string | null) {
  const stub = vi.fn<typeof fetch>((input) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url.endsWith('/sessions')) return Promise.resolve(Response.json({ token: 'efm_ss_one' }));
    if (url.endsWith('/capabilities')) {
      return Promise.resolve(
        Response.json({
          appId: 'fieldops',
          environmentId: '01980000-0000-7000-8000-0000000000ee',
          tenantId: 'tenant-a',
          actorId: 'admin-a',
          contractDigest: null,
          ...(policy === null ? {} : { preview: { data: policy } }),
        }),
      );
    }
    if (url.endsWith(`/conversations/${id}`)) return Promise.resolve(Response.json(stored));
    return Promise.resolve(new Response(null, { status: 404 }));
  });
  vi.stubGlobal('fetch', stub);
  return stub;
}

afterEach(() => vi.unstubAllGlobals());

describe('preview relay', () => {
  it('recognizes the operation', () => {
    expect(authoringOperation('POST', SEGMENTS)).toEqual({ kind: 'preview', id });
    expect(authoringOperation('GET', SEGMENTS)).toBeUndefined();
  });

  it('hands the host the draft page, its surface and the installed storage; live data goes only to the browser', async () => {
    const upstream = controlPlane('live-read-only');
    const preview = vi.fn<Preview>(() => Promise.resolve(OK));
    const response = await relay(preview).handle(post(BODY), SEGMENTS);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ page: OK.kind === 'ok' ? OK.page : null });
    const [input] = preview.mock.calls[0] ?? [];
    expect(input).toMatchObject({
      author,
      pageContext: { jobId: 'job_1' },
      installed: STORAGE,
      page: {
        feature: 'loaner-tools',
        id: 'job-tool-loans',
        slug: 'job-tool-loans',
        surface: 'custom.page',
        tree: TREE,
      },
    });
    // The control plane: two exchanges, the capabilities and the conversation. No GET has a
    // body, and no byte of the live answer reaches it.
    const calls = upstream.mock.calls.map(([url, init]) => [
      urlOf(url).replace('http://127.0.0.1:8000/api/v1/studio/', ''),
      init?.method,
    ]);
    expect(calls).toEqual([
      ['sessions', 'POST'],
      ['capabilities', 'GET'],
      ['sessions', 'POST'],
      [`conversations/${id}`, 'GET'],
    ]);
    const sentBytes = upstream.mock.calls
      .map(([, init]) =>
        init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : '',
      )
      .join('\n');
    expect(sentBytes).not.toContain(LIVE);
    expect(sentBytes).not.toContain('job_1');
  });

  it.each(['synthetic', null])(
    'keeps sample data when the policy says %s: no conversation read',
    async (policy) => {
      const upstream = controlPlane(policy);
      const preview = vi.fn<Preview>(() => Promise.resolve(OK));
      const response = await relay(preview).handle(post(BODY), SEGMENTS);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'preview_not_live' });
      expect(preview).not.toHaveBeenCalled();
      expect(upstream.mock.calls.some(([url]) => urlOf(url).includes('/conversations/'))).toBe(
        false,
      );
    },
  );

  it('is not found without a host preview source, and for a page the draft does not have', async () => {
    controlPlane('live-read-only');
    expect((await relay().handle(post(BODY), SEGMENTS)).status).toBe(404);
    const preview = vi.fn<Preview>(() => Promise.resolve(OK));
    const missing = await relay(preview).handle(post({ ...BODY, slug: 'billing' }), SEGMENTS);
    expect(missing.status).toBe(404);
    expect(preview).not.toHaveBeenCalled();
  });

  it('accepts exactly a draft page and a scalar context: never a resource, tenant or tree', async () => {
    controlPlane('live-read-only');
    const preview = vi.fn<Preview>(() => Promise.resolve(OK));
    const handlers = relay(preview);
    const bodies = [
      { ...BODY, resource: 'jobs.billing' },
      { ...BODY, tree: TREE },
      { ...BODY, tenantId: 'tenant-b' },
      { ...BODY, pageContext: { jobId: { nested: true } } },
      { ...BODY, source: 'installed' },
      { ...BODY, source: 'working' },
      { ...BODY, slug: '../x' },
    ];
    const answers = await Promise.all(bodies.map((body) => handlers.handle(post(body), SEGMENTS)));
    expect(answers.map((answer) => answer.status)).toEqual(bodies.map(() => 400));
    expect(preview).not.toHaveBeenCalled();
  });

  it('passes the host refusals on as product-language refusals', async () => {
    controlPlane('live-read-only');
    const refused = await relay(() =>
      Promise.resolve({ kind: 'refused', code: 'resource_not_authorable' }),
    ).handle(post(BODY), SEGMENTS);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: 'resource_not_authorable',
      message: expect.stringContaining('Sample data still works'),
    });
    controlPlane('live-read-only');
    const hidden = await relay(() => Promise.resolve({ kind: 'not_found' })).handle(
      post(BODY),
      SEGMENTS,
    );
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual({ code: 'not_found' });
  });

  it('previews what a running turn is changing, for its owner only', () => {
    const streams = createTurnStreams();
    const owner = { tenant: 'tenant-a', actor: 'admin-a', conversation: id };
    const turnId = '01980000-0000-7000-8000-0000000000bb';
    const stream = streams.open(turnId, owner);
    stream?.emit('ops', { turnId, lines: [], planDigest: digest('9'), preview: { pages: [] } });
    expect(streams.latestPreview(turnId, owner)).toEqual({ pages: [] });
    expect(streams.latestPreview(turnId, { ...owner, actor: 'admin-b' })).toBeUndefined();
    stream?.end();
  });
});

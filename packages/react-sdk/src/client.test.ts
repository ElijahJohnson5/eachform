import { describe, expect, it, vi } from 'vitest';

import {
  SlotRequestError,
  SubmitRequestError,
  createBrowserClient,
  exceedsDepth,
} from './client.ts';
import type { SlotRequestErrorCode } from './client.ts';
import { panel } from './test-fixtures.ts';

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    ...init,
  });
}

type FetchMock = ReturnType<typeof vi.fn<typeof fetch>>;

function mockFetch(response: Response | (() => Promise<Response>)): FetchMock {
  return vi.fn<typeof fetch>(async () => (typeof response === 'function' ? response() : response));
}

async function rejection(promise: Promise<unknown>): Promise<SlotRequestError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SlotRequestError) return error;
    throw error;
  }
  throw new Error('expected a rejection');
}

const request = { slot: 'job.details.sidebar', slotContext: { jobId: 'job_123' } };

describe('createBrowserClient: request shape', () => {
  it('POSTs the slot and context to the default same-origin endpoint', async () => {
    const fetchMock = mockFetch(json({ panels: [] }));
    const client = createBrowserClient({ fetch: fetchMock });
    await expect(client.fetchSlot(request)).resolves.toEqual({ panels: [] });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('/api/eachform/slots');
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('same-origin');
    expect(init?.cache).toBe('no-store');
    expect(init?.headers).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
      'x-eachform-request': '1',
    });
    expect(JSON.parse(typeof init?.body === 'string' ? init.body : '')).toEqual({
      slot: 'job.details.sidebar',
      slotContext: { jobId: 'job_123' },
    });
  });

  it('uses a custom endpoint path and passes the abort signal', async () => {
    const fetchMock = mockFetch(json({ panels: [] }));
    const controller = new AbortController();
    await createBrowserClient({ endpoint: '/custom/slots', fetch: fetchMock }).fetchSlot(request, {
      signal: controller.signal,
    });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('/custom/slots');
    expect(init?.signal).toBe(controller.signal);
  });

  it('uses the global fetch at call time when none is given', async () => {
    const fetchMock = mockFetch(json({ panels: [] }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await createBrowserClient().fetchSlot(request);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    'https://runtime.internal:8080/v1/resolve-slot',
    '//evil.example/slots',
    '/\\evil.example',
    'api/eachform/slots',
    'javascript:alert(1)',
    '/api\nx',
  ])('rejects the non-same-origin endpoint %j', (endpoint) => {
    expect(() => createBrowserClient({ endpoint })).toThrow(TypeError);
  });

  it('rejects an invalid slot name or context without calling fetch', async () => {
    const fetchMock = mockFetch(json({ panels: [] }));
    const client = createBrowserClient({ fetch: fetchMock });
    const badSlot = await rejection(client.fetchSlot({ slot: 'Job Details', slotContext: {} }));
    expect(badSlot.code).toBe('invalid_request');
    const badContext = await rejection(
      // @ts-expect-error: deliberately not a JSON object
      client.fetchSlot({ slot: 'job.details.sidebar', slotContext: ['x'] }),
    );
    expect(badContext.code).toBe('invalid_request');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('createBrowserClient: responses', () => {
  it('returns the panels list as-is for per-panel validation', async () => {
    const body = { panels: [panel(), { not: 'a panel' }] };
    const client = createBrowserClient({ fetch: mockFetch(json(body)) });
    await expect(client.fetchSlot(request)).resolves.toEqual(body);
  });

  it('treats 204 No Content as no panels', async () => {
    const client = createBrowserClient({ fetch: mockFetch(new Response(null, { status: 204 })) });
    await expect(client.fetchSlot(request)).resolves.toEqual({ panels: [] });
  });

  const failures: readonly [string, () => Promise<Response>, SlotRequestErrorCode][] = [
    ['network failure', () => Promise.reject(new TypeError('Failed to fetch')), 'network'],
    ['HTTP 403', async () => json({ error: 'forbidden' }, { status: 403 }), 'http_status'],
    ['HTTP 500', async () => new Response('oops', { status: 500 }), 'http_status'],
    [
      'HTML login page',
      async () => new Response('<html>', { headers: { 'content-type': 'text/html' } }),
      'bad_content_type',
    ],
    [
      'invalid JSON',
      async () => new Response('{"panels": [', { headers: { 'content-type': 'application/json' } }),
      'bad_json',
    ],
    ['bad envelope', async () => json({ panel: [] }), 'invalid_response'],
    ['extra envelope key', async () => json({ panels: [], runtimeToken: 'x' }), 'invalid_response'],
    [
      'oversize body',
      async () =>
        new Response(`{"panels":[],"x":"${'a'.repeat(1024 * 1024)}"}`, {
          headers: { 'content-type': 'application/json' },
        }),
      'too_large',
    ],
    [
      'body nested deeper than 64',
      async () =>
        new Response(`{"panels":[],"x":${'['.repeat(64)}${']'.repeat(64)}}`, {
          headers: { 'content-type': 'application/json' },
        }),
      'too_deep',
    ],
    [
      '17 panels',
      async () => json({ panels: Array.from({ length: 17 }, () => 'p') }),
      'invalid_response',
    ],
  ];

  it.each(failures)('rejects a %s with a SlotRequestError', async (_label, respond, code) => {
    const client = createBrowserClient({ fetch: vi.fn<typeof fetch>(respond) });
    const error = await rejection(client.fetchSlot(request));
    expect(error.code).toBe(code);
  });

  it('reports the HTTP status', async () => {
    const client = createBrowserClient({ fetch: mockFetch(json({}, { status: 401 })) });
    expect((await rejection(client.fetchSlot(request))).status).toBe(401);
  });

  it('rethrows aborts as aborts', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    const pending = createBrowserClient({ fetch: fetchMock }).fetchSlot(request, {
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('exceedsDepth', () => {
  const slash = String.fromCodePoint(92);

  it('counts arrays and objects outside strings, a top-level object being depth 1', () => {
    expect(exceedsDepth('{}', 1)).toBe(false);
    expect(exceedsDepth('{"a":[]}', 1)).toBe(true);
    expect(exceedsDepth('{"a":[]}', 2)).toBe(false);
    expect(exceedsDepth('[[[1]],[[2]]]', 3)).toBe(false);
    expect(exceedsDepth('{"a":"[[[{{{"}', 1)).toBe(false);
  });

  it('skips escaped quotes inside strings', () => {
    // {"a":"\"[["} has depth 1; {"a":"\\","b":[]} has depth 2.
    expect(exceedsDepth(`{"a":"${slash}"[["}`, 1)).toBe(false);
    expect(exceedsDepth(`{"a":"${slash}${slash}","b":[]}`, 1)).toBe(true);
  });
});

describe('createBrowserClient: pages', () => {
  const page = { surface: 'custom.page', slug: 'open-jobs', pageContext: { jobId: 'job_1' } };
  const submission = {
    ...page,
    feature: 'installation-compliance',
    pageId: 'inspection-panel',
    formId: 'add',
    values: { name: 'x' },
  };

  it('refuses a page submission naming an invalid page before any request', async () => {
    const fetchMock = mockFetch(json({ panel: null }));
    const client = createBrowserClient({ fetch: fetchMock });
    await Promise.all(
      ['Open-Jobs', 'a/b', '', 'a'.repeat(65)].map(async (slug) => {
        await expect(client.submitPageForm?.({ ...submission, slug })).rejects.toBeInstanceOf(
          SubmitRequestError,
        );
      }),
    );
    await expect(
      client.submitPageForm?.({ ...submission, expectedVersion: 0 }),
    ).rejects.toBeInstanceOf(SubmitRequestError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses page endpoints that are not same-origin paths', () => {
    expect(() => createBrowserClient({ pageSubmitEndpoint: 'https://evil.example/x' })).toThrow(
      TypeError,
    );
    expect(() => createBrowserClient({ pageEndpoint: '//evil.example/x' })).toThrow(TypeError);
  });

  it('loads a page panel, null on 404, and refuses a page response for another slug', async () => {
    const answer = { page: { slug: 'open-jobs', title: 'Open jobs', panel: panel() } };
    const ok = createBrowserClient({ fetch: mockFetch(json(answer)) });
    expect(await ok.fetchPage?.(page)).toMatchObject({ panelId: 'inspection-panel' });
    const gone = createBrowserClient({ fetch: mockFetch(json({}, { status: 404 })) });
    expect(await gone.fetchPage?.(page)).toBeNull();
    const other = { page: { ...answer.page, slug: 'other' } };
    const wrong = createBrowserClient({ fetch: mockFetch(json(other)) });
    expect((await rejection(wrong.fetchPage?.(page) ?? Promise.resolve())).code).toBe(
      'invalid_response',
    );
  });
});

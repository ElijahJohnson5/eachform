// The browser client's submit route: request shape, idempotency keys, the one automatic retry,
// and how answers (refreshed panel, 409, problem details, failures) are read.
import { describe, expect, it, vi } from 'vitest';

import { SubmitRequestError, createBrowserClient, parseProblem } from './client.ts';
import type { ActionTrigger, FormSubmission, SubmitOutcome } from './client.ts';
import { inspectionPanel } from './test-fixtures.ts';

const submission: FormSubmission = {
  slot: 'job.details.sidebar',
  slotContext: { jobId: 'job_1' },
  feature: 'installation-compliance',
  panelId: 'inspection-panel',
  formId: 'inspection',
  values: { photos: true, wiring: false },
  expectedVersion: 3,
};

const trigger: ActionTrigger = {
  slot: 'job.details.sidebar',
  slotContext: { jobId: 'job_1' },
  feature: 'installation-compliance',
  panelId: 'inspection-panel',
  action: 'jobs.approve',
  trigger: '/root/children/1',
};

function json(body: unknown, status = 200, type = 'application/json'): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
}

type FetchMock = ReturnType<typeof vi.fn<typeof fetch>>;

/** A fetch answering each call with the next response (or throwing it, for an Error). */
function sequence(...answers: (Response | Error)[]): FetchMock {
  const queue = [...answers];
  return vi.fn<typeof fetch>(async () => {
    const next = queue.shift();
    if (next === undefined) throw new Error('no more answers');
    if (next instanceof Error) throw next;
    return next;
  });
}

function bodies(fetchMock: FetchMock): Record<string, unknown>[] {
  return fetchMock.mock.calls.map(([, init]) =>
    JSON.parse(typeof init?.body === 'string' ? init.body : 'null'),
  );
}

const client = (fetchMock: FetchMock): ReturnType<typeof createBrowserClient> =>
  createBrowserClient({ fetch: fetchMock, retryDelayMs: 0 });

async function submitWith(fetchMock: FetchMock): Promise<SubmitOutcome | undefined> {
  return client(fetchMock).submitForm?.(submission);
}

async function failure(promise: Promise<unknown> | undefined): Promise<SubmitRequestError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SubmitRequestError) return error;
    throw error;
  }
  throw new Error('expected a rejection');
}

describe('submitForm: request', () => {
  it('POSTs the draft body to the same-origin submit route with the CSRF header', async () => {
    const fetchMock = sequence(json(inspectionPanel(null)));
    await submitWith(fetchMock);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('/api/adaptive/submit');
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('same-origin');
    expect(init?.cache).toBe('no-store');
    expect(init?.headers).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
      'x-adaptive-request': '1',
    });
    const [body] = bodies(fetchMock);
    expect(Object.keys(body ?? {}).toSorted()).toEqual([
      'expectedVersion',
      'feature',
      'formId',
      'idempotencyKey',
      'panelId',
      'slot',
      'slotContext',
      'values',
    ]);
    expect(body).toMatchObject({ ...submission });
    expect(body?.['idempotencyKey']).toMatch(/^[0-9a-f]{32}$/);
  });

  it('sends expectedVersion null for a record that does not exist yet', async () => {
    const fetchMock = sequence(json(inspectionPanel(null)));
    await client(fetchMock).submitForm?.({ ...submission, expectedVersion: null });
    expect(bodies(fetchMock)[0]?.['expectedVersion']).toBeNull();
  });

  it('uses a custom same-origin submit endpoint and refuses absolute ones', async () => {
    const fetchMock = sequence(json(inspectionPanel(null)));
    await createBrowserClient({ fetch: fetchMock, submitEndpoint: '/x/submit' }).submitForm?.(
      submission,
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/x/submit');
    for (const submitEndpoint of ['https://evil.example/submit', '//evil.example', '/a\\b']) {
      expect(() => createBrowserClient({ submitEndpoint })).toThrow(TypeError);
    }
  });

  it('generates a fresh 128-bit key for every submit attempt', async () => {
    const fetchMock = sequence(...Array.from({ length: 20 }, () => json(inspectionPanel(null))));
    const browser = client(fetchMock);
    const keys = new Set<unknown>();
    for (let i = 0; i < 20; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one attempt after the other, like a user
      const outcome = await browser.submitForm?.(submission);
      keys.add(outcome?.idempotencyKey);
    }
    expect(keys.size).toBe(20);
    expect(bodies(fetchMock).map((body) => body['idempotencyKey'])).toEqual([...keys]);
  });

  it('refuses malformed submissions without sending anything', async () => {
    const fetchMock = sequence();
    const browser = client(fetchMock);
    const bad: FormSubmission[] = [
      { ...submission, slot: 'not a slot' },
      { ...submission, feature: 'Bad_Feature' },
      { ...submission, panelId: '' },
      { ...submission, formId: 'Inspection' },
      { ...submission, values: { 'bad name': true } },
      { ...submission, values: { n: Number.NaN } },
      { ...submission, expectedVersion: 0 },
      { ...submission, expectedVersion: 1.5 },
    ];
    for (const item of bad) {
      // oxlint-disable-next-line no-await-in-loop -- independent cases, in order
      expect((await failure(browser.submitForm?.(item))).code).toBe('invalid_request');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a body over 16 KiB', async () => {
    const fetchMock = sequence();
    const values = { notes: 'x'.repeat(16 * 1024) };
    const error = await failure(client(fetchMock).submitForm?.({ ...submission, values }));
    expect(error.code).toBe('too_large');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('submitForm: automatic retry', () => {
  it('retries a network failure once with the same idempotency key', async () => {
    const fetchMock = sequence(new TypeError('Failed to fetch'), json(inspectionPanel(null)));
    const outcome = await submitWith(fetchMock);
    expect(outcome?.kind).toBe('ok');
    const [first, second] = bodies(fetchMock);
    expect(second).toEqual(first);
    expect(second?.['idempotencyKey']).toBe(outcome?.idempotencyKey);
  });

  it.each([502, 503, 504])('retries a %i once with the same key', async (status) => {
    const fetchMock = sequence(json({ title: 'busy' }, status), json(inspectionPanel(null)));
    expect((await submitWith(fetchMock))?.kind).toBe('ok');
    const [first, second] = bodies(fetchMock);
    expect(second?.['idempotencyKey']).toBe(first?.['idempotencyKey']);
  });

  it('gives up after one retry: network failure', async () => {
    const fetchMock = sequence(new TypeError('offline'), new TypeError('offline'));
    expect((await failure(submitWith(fetchMock))).code).toBe('network');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up after one retry: the last status is the answer', async () => {
    const fetchMock = sequence(json({}, 503), json({ detail: 'Try later.' }, 503));
    const outcome = await submitWith(fetchMock);
    expect(outcome).toMatchObject({
      kind: 'rejected',
      problem: { status: 503, detail: 'Try later.' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([400, 403, 409, 422, 500])('does not retry a %i', async (status) => {
    const fetchMock = sequence(json({}, status));
    await submitWith(fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry an aborted request', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>(async () => {
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    });
    await expect(
      client(fetchMock).submitForm?.(submission, { signal: controller.signal }),
    ).rejects.toThrow('aborted');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('submitForm: answers', () => {
  it('returns the refreshed panel, bare or wrapped in { panel }', async () => {
    const refreshed = inspectionPanel({ version: 4, photos: true, wiring: false });
    expect(await submitWith(sequence(json(refreshed)))).toMatchObject({
      kind: 'ok',
      panel: refreshed,
    });
    expect(await submitWith(sequence(json({ panel: refreshed })))).toMatchObject({
      kind: 'ok',
      panel: refreshed,
    });
  });

  it('rejects a success answer that is not JSON', async () => {
    const html = new Response('<p>ok</p>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
    expect((await failure(submitWith(sequence(html)))).code).toBe('bad_content_type');
    const broken = new Response('{', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    expect((await failure(submitWith(sequence(broken)))).code).toBe('bad_json');
  });

  it('reads a 409 as a conflict with the current record', async () => {
    const record = { id: 'job_1', version: 5, photos: false, wiring: true };
    const outcome = await submitWith(
      sequence(json({ title: 'Conflict', status: 409, record }, 409, 'application/problem+json')),
    );
    expect(outcome).toMatchObject({ kind: 'conflict', record, problem: { status: 409 } });
  });

  it('reads a 409 without a usable record', async () => {
    const outcome = await submitWith(sequence(new Response('', { status: 409 })));
    expect(outcome).toMatchObject({ kind: 'conflict', record: null });
  });

  it('reads 422 problem details with field errors', async () => {
    const problem = {
      type: 'about:blank',
      title: 'Invalid values',
      status: 422,
      detail: 'Two answers need attention.',
      code: 'invalid_values',
      errors: [
        { field: 'photos', message: 'Upload the photos first.' },
        { pointer: '/values/wiring' },
        { pointer: '/slot' },
        { field: 'Bad Name', message: 'x' },
        'nonsense',
      ],
    };
    const outcome = await submitWith(sequence(json(problem, 422, 'application/problem+json')));
    expect(outcome).toEqual({
      kind: 'rejected',
      idempotencyKey: outcome?.idempotencyKey,
      problem: {
        status: 422,
        title: 'Invalid values',
        detail: 'Two answers need attention.',
        code: 'invalid_values',
        fieldErrors: [
          { field: 'photos', message: 'Upload the photos first.' },
          { field: 'wiring' },
        ],
      },
    });
  });
});

describe('parseProblem', () => {
  it('drops text that breaks the message rules and anything not problem-shaped', () => {
    expect(
      parseProblem(422, {
        title: 'a‮b',
        detail: 'x'.repeat(501),
        code: '<script>',
        errors: [{ field: 'photos', message: 'line\nbreak' }],
      }),
    ).toEqual({ status: 422, fieldErrors: [{ field: 'photos' }] });
    expect(parseProblem(500, ['x'])).toEqual({ status: 500, fieldErrors: [] });
    expect(parseProblem(500, null)).toEqual({ status: 500, fieldErrors: [] });
  });

  it('reads at most 32 field errors', () => {
    const errors = Array.from({ length: 100 }, () => ({ field: 'photos' }));
    expect(parseProblem(422, { errors }).fieldErrors).toHaveLength(32);
  });
});

describe('triggerAction', () => {
  it('POSTs the action and the button pointer, never its input', async () => {
    const fetchMock = sequence(json(inspectionPanel(null)));
    const outcome = await client(fetchMock).triggerAction?.(trigger);
    expect(outcome?.kind).toBe('ok');
    const [body] = bodies(fetchMock);
    expect(body).toEqual({ ...trigger, idempotencyKey: outcome?.idempotencyKey });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/adaptive/submit');
  });

  it('refuses a malformed trigger', async () => {
    const fetchMock = sequence();
    const browser = client(fetchMock);
    for (const item of [
      { ...trigger, action: 'approve' },
      { ...trigger, trigger: 'children/1' },
      { ...trigger, trigger: '/root/../x' },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- independent cases, in order
      expect((await failure(browser.triggerAction?.(item))).code).toBe('invalid_request');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('retries with the same key and uses a new key per trigger', async () => {
    const fetchMock = sequence(
      new TypeError('offline'),
      json(inspectionPanel(null)),
      json(inspectionPanel(null)),
    );
    const browser = client(fetchMock);
    await browser.triggerAction?.(trigger);
    await browser.triggerAction?.(trigger);
    const [first, retry, next] = bodies(fetchMock).map((body) => body['idempotencyKey']);
    expect(retry).toBe(first);
    expect(next).not.toBe(first);
  });
});

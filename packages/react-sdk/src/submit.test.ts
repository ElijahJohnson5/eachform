// The browser client's submit route: request shape, idempotency keys, the one automatic retry,
// and how answers (submit-response, submit-problem, failures) are read.
import { describe, expect, it, vi } from 'vitest';

import { SubmitRequestError, createBrowserClient, parseProblem } from './client.ts';
import type { ButtonPressSubmission, FormSubmission, SubmitOutcome } from './client.ts';
import { inspectionPanel } from './test-fixtures.ts';
import { problem as problemAnswer } from './test-harness.ts';

const submission: FormSubmission = {
  slot: 'job.details.sidebar',
  slotContext: { jobId: 'job_1' },
  feature: 'installation-compliance',
  panelId: 'inspection-panel',
  formId: 'inspection',
  values: { photos: true, wiring: false },
  expectedVersion: 3,
};

const press: ButtonPressSubmission = {
  slot: 'job.details.sidebar',
  slotContext: { jobId: 'job_1' },
  feature: 'installation-compliance',
  panelId: 'inspection-panel',
  buttonId: 'approve',
};

function json(body: unknown, status = 200, type = 'application/json'): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
}

/** A `submit-response` with no panel (it no longer renders). */
const done = (): Response => json({ panel: null });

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
  it('POSTs the submit-request to the same-origin submit route with the CSRF header', async () => {
    const fetchMock = sequence(done());
    await submitWith(fetchMock);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('/api/eachform/submit');
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('same-origin');
    expect(init?.cache).toBe('no-store');
    expect(init?.headers).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
      'x-eachform-request': '1',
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
    const fetchMock = sequence(done());
    await client(fetchMock).submitForm?.({ ...submission, expectedVersion: null });
    expect(bodies(fetchMock)[0]?.['expectedVersion']).toBeNull();
  });

  it('leaves expectedVersion out for a form that saves no record', async () => {
    const fetchMock = sequence(done());
    const { expectedVersion: _version, ...withoutVersion } = submission;
    await client(fetchMock).submitForm?.(withoutVersion);
    expect(Object.hasOwn(bodies(fetchMock)[0] ?? {}, 'expectedVersion')).toBe(false);
  });

  it('uses a custom same-origin submit endpoint and refuses absolute ones', async () => {
    const fetchMock = sequence(done());
    await createBrowserClient({ fetch: fetchMock, submitEndpoint: '/x/submit' }).submitForm?.(
      submission,
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/x/submit');
    for (const submitEndpoint of ['https://evil.example/submit', '//evil.example', '/a\\b']) {
      expect(() => createBrowserClient({ submitEndpoint })).toThrow(TypeError);
    }
  });

  it('generates a fresh 128-bit key for every submit attempt', async () => {
    const fetchMock = sequence(...Array.from({ length: 20 }, () => done()));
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
      { ...submission, values: { n: [] } },
      { ...submission, values: { n: [true] } },
      { ...submission, values: { n: { a: 1 } } },
      { ...submission, values: { n: 'x'.repeat(10_001) } },
      { ...submission, values: { n: '\uD800' } },
      {
        ...submission,
        values: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`v${i}`, true])),
      },
      { ...submission, slotContext: { a: [[[[[[[[[[[[[[[1]]]]]]]]]]]]]]] } },
      { ...submission, expectedVersion: 0 },
      { ...submission, expectedVersion: 1.5 },
      { ...submission, expectedVersion: 2 ** 53 },
    ];
    for (const item of bad) {
      // oxlint-disable-next-line no-await-in-loop -- independent cases, in order
      expect((await failure(browser.submitForm?.(item))).code).toBe('invalid_request');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a body over 16 KiB', async () => {
    const fetchMock = sequence();
    const slotContext = { jobId: 'x'.repeat(16 * 1024) };
    const error = await failure(client(fetchMock).submitForm?.({ ...submission, slotContext }));
    expect(error.code).toBe('too_large');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('submitForm: automatic retry', () => {
  it('retries a network failure once with the same idempotency key', async () => {
    const fetchMock = sequence(new TypeError('Failed to fetch'), done());
    const outcome = await submitWith(fetchMock);
    expect(outcome?.kind).toBe('ok');
    const [first, second] = bodies(fetchMock);
    expect(second).toEqual(first);
    expect(second?.['idempotencyKey']).toBe(outcome?.idempotencyKey);
  });

  it.each([502, 503, 504])('retries a %i once with the same key', async (status) => {
    const fetchMock = sequence(json({ title: 'busy' }, status), done());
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
    const fetchMock = sequence(
      json({}, 503),
      problemAnswer(503, { code: 'runtime_unavailable', detail: 'Try later.' }),
    );
    const outcome = await submitWith(fetchMock);
    expect(outcome).toMatchObject({
      kind: 'rejected',
      problem: { status: 503, code: 'runtime_unavailable', detail: 'Try later.' },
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
  it('returns the refreshed panel of a submit-response, validated', async () => {
    const refreshed = inspectionPanel({ version: 4, photos: true, wiring: false });
    const outcome = await submitWith(sequence(json({ panel: refreshed })));
    expect(outcome).toMatchObject({
      kind: 'ok',
      panel: {
        feature: 'installation-compliance',
        data: { inspection: { version: 4, body: { photos: true, wiring: false } } },
      },
    });
    expect(await submitWith(sequence(json({ panel: null })))).toMatchObject({
      kind: 'ok',
      panel: null,
    });
  });

  it('marks a success answer that is not a submit-response as unusable', async () => {
    const refreshed = inspectionPanel({ version: 4, photos: true, wiring: false });
    for (const body of [
      refreshed,
      { panel: refreshed, extra: 1 },
      { panel: { ...refreshed, forms: {} } },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- independent cases, in order
      expect(await submitWith(sequence(json(body)))).toMatchObject({
        kind: 'ok',
        panel: undefined,
      });
    }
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

  it('reads a version_conflict as a conflict with the current record and panel', async () => {
    const current = { version: 5, value: { photos: false, wiring: true } };
    const refreshed = inspectionPanel({ version: 5, photos: false, wiring: true });
    const outcome = await submitWith(sequence(problemAnswer(409, { current, panel: refreshed })));
    expect(outcome).toMatchObject({
      kind: 'conflict',
      current,
      problem: { status: 409, code: 'version_conflict', panel: { panelId: 'inspection-panel' } },
    });
  });

  it('reads a conflict whose record is gone, and other 409s as refusals', async () => {
    expect(await submitWith(sequence(problemAnswer(409)))).toMatchObject({
      kind: 'conflict',
      current: null,
    });
    const busy = problemAnswer(409, { code: 'action_in_progress', detail: 'Still saving.' });
    expect(await submitWith(sequence(busy))).toMatchObject({
      kind: 'rejected',
      problem: { status: 409, code: 'action_in_progress', detail: 'Still saving.' },
    });
    // Not a problem document: no code, so not a version conflict either.
    expect(await submitWith(sequence(new Response('', { status: 409 })))).toMatchObject({
      kind: 'rejected',
      problem: { status: 409, fieldErrors: [], reasons: [] },
    });
  });

  it('reads invalid_values problems with field errors', async () => {
    const errors = [
      { field: 'photos', message: 'Upload the photos first.' },
      { field: 'wiring', message: 'Check the wiring.' },
    ];
    const outcome = await submitWith(
      sequence(problemAnswer(422, { detail: 'Two answers need attention.', errors })),
    );
    expect(outcome).toEqual({
      kind: 'rejected',
      idempotencyKey: outcome?.idempotencyKey,
      problem: {
        status: 422,
        code: 'invalid_values',
        title: 'Request refused',
        detail: 'Two answers need attention.',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        fieldErrors: errors,
        reasons: [],
      },
    });
  });

  it('reads action_blocked problems with their guard reasons', async () => {
    const reasons = [
      { feature: 'installation-compliance', code: 'photos', message: '3 photos required.' },
    ];
    const outcome = await submitWith(
      sequence(problemAnswer(403, { code: 'action_blocked', reasons, panel: null })),
    );
    expect(outcome).toMatchObject({
      kind: 'rejected',
      problem: { code: 'action_blocked', reasons, panel: null },
    });
  });
});

describe('parseProblem', () => {
  const valid = {
    type: 'about:blank',
    title: 'Invalid values',
    status: 422,
    detail: 'Check the answers.',
    code: 'invalid_values',
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
  };

  it('uses nothing from a body that is not a valid submit-problem', () => {
    const bare = { status: 422, fieldErrors: [], reasons: [] };
    for (const body of [
      { ...valid, title: 'a\u202Eb' },
      { ...valid, detail: 'x'.repeat(501) },
      { ...valid, code: '<script>' },
      { ...valid, errors: [{ field: 'photos', message: 'line\nbreak' }] },
      { ...valid, errors: [{ pointer: '/values/wiring', message: 'x' }] },
      { ...valid, errors: [] },
      { ...valid, stack: 'Error: at x' },
      { ...valid, current: null },
      { ...valid, reasons: [{ feature: 'f', code: 'c', message: 'm' }] },
      ['x'],
      null,
    ]) {
      expect(parseProblem(422, body)).toEqual(bare);
    }
  });

  it('uses nothing when the body names another status than the answer', () => {
    expect(parseProblem(500, valid)).toEqual({ status: 500, fieldErrors: [], reasons: [] });
  });

  it('reads at most 32 field errors: more make the problem unusable', () => {
    const errors = Array.from({ length: 33 }, () => ({ field: 'photos', message: 'x' }));
    expect(parseProblem(422, { ...valid, errors }).code).toBeUndefined();
    expect(parseProblem(422, { ...valid, errors: errors.slice(1) }).fieldErrors).toHaveLength(32);
  });
});

describe('pressButton', () => {
  it('POSTs the button id only, never an action or its input', async () => {
    const fetchMock = sequence(done());
    const outcome = await client(fetchMock).pressButton?.(press);
    expect(outcome?.kind).toBe('ok');
    const [body] = bodies(fetchMock);
    expect(body).toEqual({ ...press, idempotencyKey: outcome?.idempotencyKey });
    expect(Object.keys(body ?? {}).toSorted()).toEqual([
      'buttonId',
      'feature',
      'idempotencyKey',
      'panelId',
      'slot',
      'slotContext',
    ]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/eachform/submit');
  });

  it('refuses a malformed button id', async () => {
    const fetchMock = sequence();
    const browser = client(fetchMock);
    for (const item of [
      { ...press, buttonId: 'Approve' },
      { ...press, buttonId: '/root/children/1' },
      { ...press, buttonId: 'a'.repeat(65) },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- independent cases, in order
      expect((await failure(browser.pressButton?.(item))).code).toBe('invalid_request');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('retries with the same key and uses a new key per press', async () => {
    const fetchMock = sequence(new TypeError('offline'), done(), done());
    const browser = client(fetchMock);
    await browser.pressButton?.(press);
    await browser.pressButton?.(press);
    const [first, retry, next] = bodies(fetchMock).map((body) => body['idempotencyKey']);
    expect(retry).toBe(first);
    expect(next).not.toBe(first);
  });
});

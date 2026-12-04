/**
 * A slot on a page with a routed fake `fetch` behind the real browser client: the slot route
 * answers with the given panels, the submit route with queued answers. Test-only (not exported
 * from the package entry; `test-*` files are left out of the library build and the bundle).
 */

import { render } from '@testing-library/react';
import type { RenderResult } from '@testing-library/react';
import { createElement } from 'react';
import { vi } from 'vitest';

import { createBrowserClient } from './client.ts';
import type { HostComponents } from './components.tsx';
import type { EachformErrorEvent } from './events.ts';
import { FeatureSlot } from './feature-slot.tsx';
import { EachformProvider } from './provider.tsx';
import { isPlainObject } from './validate.ts';

export type Answer = Response | Error | Promise<Response>;

export interface Harness {
  readonly fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
  /** Parsed bodies of the submit requests, in order (retries included). */
  submits(): Record<string, unknown>[];
  /** Number of slot requests so far. */
  slotRequests(): number;
  /** Queues answers for the next submit requests. */
  answer(...answers: Answer[]): void;
  /** Replaces what the slot route answers from now on. */
  setPanels(panels: readonly unknown[]): void;
  readonly events: EachformErrorEvent[];
}

export function json(body: unknown, status = 200, type = 'application/json'): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
}

/** The problem code a {@link problem} gets by default for `status`. */
function defaultCode(status: number): string {
  if (status === 409) return 'version_conflict';
  if (status === 422) return 'invalid_values';
  if (status === 403) return 'action_denied';
  return 'action_failed';
}

/**
 * A canonical `submit-problem` answer: defaults for every required member (and `current: null`
 * for a `version_conflict`), overridden by `body`.
 */
export function problem(status: number, body: Record<string, unknown> = {}): Response {
  const code = typeof body['code'] === 'string' ? body['code'] : defaultCode(status);
  return json(
    {
      type: 'about:blank',
      title: 'Request refused',
      status,
      detail: 'The request was refused.',
      code,
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      ...(code === 'version_conflict' ? { current: null } : {}),
      ...body,
    },
    status,
    'application/problem+json',
  );
}

/** A canonical `submit-response` answer with the refreshed `panel` (or `null`). */
export function refreshedAnswer(panel: unknown): Response {
  return json({ panel });
}

/** A promise for a response, settled by the test. */
export function deferred(): {
  readonly promise: Promise<Response>;
  resolve(response: Response): void;
} {
  const { promise, resolve } = Promise.withResolvers<Response>();
  return { promise, resolve };
}

export function harness(initialPanels: readonly unknown[]): Harness {
  let panels = initialPanels;
  const queue: Answer[] = [];
  const submitBodies: Record<string, unknown>[] = [];
  let slots = 0;
  const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
    const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : 'null');
    if (url === '/api/eachform/slots') {
      slots += 1;
      return json({ panels });
    }
    submitBodies.push(isPlainObject(body) ? { ...body } : {});
    const next = queue.shift();
    if (next === undefined) throw new Error('no submit answer queued');
    if (next instanceof Error) throw next;
    return next;
  });
  return {
    fetchMock,
    submits: () => submitBodies,
    slotRequests: () => slots,
    answer: (...answers) => {
      queue.push(...answers);
    },
    setPanels: (next) => {
      panels = next;
    },
    events: [],
  };
}

/** Renders `<FeatureSlot name="job.details.sidebar" context={{ jobId: 'job_1' }}>` for `h`. */
export function renderSlot(h: Harness, components?: Partial<HostComponents>): RenderResult {
  const client = createBrowserClient({ fetch: h.fetchMock, retryDelayMs: 0 });
  return render(
    createElement(
      EachformProvider,
      {
        client,
        onError: (event: EachformErrorEvent) => {
          h.events.push(event);
        },
        ...(components === undefined ? {} : { components }),
      },
      createElement('h1', null, 'Job details'),
      createElement(FeatureSlot, { name: 'job.details.sidebar', context: { jobId: 'job_1' } }),
    ),
  );
}

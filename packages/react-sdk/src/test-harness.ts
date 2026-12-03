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
import type { AdaptiveErrorEvent } from './events.ts';
import { FeatureSlot } from './feature-slot.tsx';
import { AdaptiveProvider } from './provider.tsx';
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
  readonly events: AdaptiveErrorEvent[];
}

export function json(body: unknown, status = 200, type = 'application/json'): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
}

export function problem(status: number, body: Record<string, unknown>): Response {
  return json({ type: 'about:blank', status, ...body }, status, 'application/problem+json');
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
    if (url === '/api/adaptive/slots') {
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
      AdaptiveProvider,
      {
        client,
        onError: (event: AdaptiveErrorEvent) => {
          h.events.push(event);
        },
        ...(components === undefined ? {} : { components }),
      },
      createElement('h1', null, 'Job details'),
      createElement(FeatureSlot, { name: 'job.details.sidebar', context: { jobId: 'job_1' } }),
    ),
  );
}

/**
 * Browser client for the host's same-origin routes: the slot route (`slot-response`) and the
 * submit route for forms and action buttons (`submit-request` → `submit-response` or
 * `submit-problem`; protocol/README.md, "Submitting").
 *
 * The browser only ever talks to the host app, with the host's own session cookie. It never sees
 * runtime URLs or credentials: the host server resolves tenant and actor from its session, asks
 * the runtime, resolves resource data, and returns renderable panels. A submission carries no
 * identity and no tree: the server re-resolves the slot and finds the form or button itself.
 *
 * Feature pages (ADR-0015, ADR-0016) use two more routes: the page route (`page-response`, to
 * reload a page after a submit) and the page submit route (`page-submit-request`), where the
 * server re-resolves the page by slug instead of a slot.
 */

import {
  assertSameOriginPath,
  buttonBody,
  checkPage,
  encoder,
  exceedsDepth,
  formBody,
  newIdempotencyKey,
  pageFormBody,
  pagePanel,
  parseProblem,
  readJson,
} from './client-requests.ts';
import type { JsonReadError } from './client-requests.ts';
import {
  DEFAULT_PAGE_ENDPOINT,
  DEFAULT_PAGE_SUBMIT_ENDPOINT,
  DEFAULT_SLOT_ENDPOINT,
  DEFAULT_SUBMIT_ENDPOINT,
  EACHFORM_REQUEST_HEADER,
  SlotRequestError,
  SubmitRequestError,
} from './client-types.ts';
import type { BrowserClientOptions, EachformBrowserClient, SubmitOutcome } from './client-types.ts';
import { IDEMPOTENCY_KEY_PATTERN, LIMITS, PRIMITIVE_NAME_PATTERN } from './protocol.ts';
import type {
  ButtonPress,
  FormSubmission as FormSubmissionDocument,
  PageSubmitRequest,
} from './protocol.ts';
import {
  isPlainObject,
  validateSlotResponse,
  validateSubmitProblem,
  validateSubmitResponse,
} from './validate.ts';

export {
  DEFAULT_PAGE_ENDPOINT,
  DEFAULT_PAGE_SUBMIT_ENDPOINT,
  DEFAULT_SLOT_ENDPOINT,
  DEFAULT_SUBMIT_ENDPOINT,
  EACHFORM_REQUEST_HEADER,
  SlotRequestError,
  SubmitRequestError,
} from './client-types.ts';
export type {
  BrowserClientOptions,
  ButtonPressSubmission,
  EachformBrowserClient,
  FetchSlotOptions,
  FormSubmission,
  PageFormSubmission,
  PageRequest,
  SlotRequest,
  SlotRequestErrorCode,
  SubmitOptions,
  SubmitOutcome,
  SubmitProblem,
  SubmitRequestErrorCode,
} from './client-types.ts';
export { exceedsDepth, newIdempotencyKey, parseProblem } from './client-requests.ts';

/** A path on the page's own origin: starts with one `/`, no scheme, host or backslash tricks. */

/** Statuses worth one automatic retry of the same attempt (same idempotency key). */
const RETRY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export function createBrowserClient(options: BrowserClientOptions = {}): EachformBrowserClient {
  const endpoint = options.endpoint ?? DEFAULT_SLOT_ENDPOINT;
  assertSameOriginPath(endpoint, DEFAULT_SLOT_ENDPOINT);
  const submitEndpoint = options.submitEndpoint ?? DEFAULT_SUBMIT_ENDPOINT;
  assertSameOriginPath(submitEndpoint, DEFAULT_SUBMIT_ENDPOINT);
  const pageEndpoint = options.pageEndpoint ?? DEFAULT_PAGE_ENDPOINT;
  assertSameOriginPath(pageEndpoint, DEFAULT_PAGE_ENDPOINT);
  const pageSubmitEndpoint = options.pageSubmitEndpoint ?? DEFAULT_PAGE_SUBMIT_ENDPOINT;
  assertSameOriginPath(pageSubmitEndpoint, DEFAULT_PAGE_SUBMIT_ENDPOINT);
  const customFetch = options.fetch;
  const retryDelayMs = options.retryDelayMs ?? 300;

  const post = (url: string, body: string, signal: AbortSignal | undefined): Promise<Response> => {
    const init: RequestInit = {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        [EACHFORM_REQUEST_HEADER]: '1',
      },
      body,
    };
    if (signal) init.signal = signal;
    return (customFetch ?? globalThis.fetch)(url, init);
  };

  /** One submit attempt: one key, at most one automatic retry with that same key. */
  const submit = async (
    body: FormSubmissionDocument | ButtonPress | PageSubmitRequest,
    signal: AbortSignal | undefined,
    url: string = submitEndpoint,
  ): Promise<SubmitOutcome> => {
    const { idempotencyKey } = body;
    const text = JSON.stringify(body);
    if (encoder.encode(text).byteLength > LIMITS.maxSubmitBytes) {
      throw new SubmitRequestError('too_large', 'submission is larger than 16 KiB');
    }
    if (exceedsDepth(text, LIMITS.maxSubmitDepth)) {
      throw new SubmitRequestError('invalid_request', 'submission nests deeper than 16');
    }
    /** One request; `undefined` for a network failure (an abort is rethrown). */
    const send = async (): Promise<Response | undefined> => {
      try {
        return await post(url, text, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        return undefined;
      }
    };
    let response = await send();
    if (response === undefined || RETRY_STATUSES.has(response.status)) {
      // The automatic retry repeats the same body, so the same idempotency key: the server
      // applies the attempt at most once even if the first request did arrive.
      await wait(retryDelayMs, signal);
      if (signal?.aborted) throw signal.reason;
      response = (await send()) ?? response;
    }
    if (response === undefined) throw new SubmitRequestError('network', 'submit request failed');

    if (response.ok) {
      const read = await readJson(response, false);
      if (!read.ok) throw new SubmitRequestError(read.code, 'submit route did not answer JSON');
      const result = validateSubmitResponse(read.value);
      return { kind: 'ok', panel: result.ok ? result.value.panel : undefined, idempotencyKey };
    }
    const read = await readJson(response, true);
    const answer = read.ok ? read.value : null;
    const problem = parseProblem(response.status, answer);
    if (problem.code === 'version_conflict') {
      const result = validateSubmitProblem(answer);
      const current = result.ok ? (result.value.current ?? null) : null;
      return { kind: 'conflict', current, problem, idempotencyKey };
    }
    return { kind: 'rejected', problem, idempotencyKey };
  };

  return {
    async fetchSlot(request, fetchOptions = {}) {
      if (
        typeof request.slot !== 'string' ||
        request.slot.length > LIMITS.maxPrimitiveNameLength ||
        !PRIMITIVE_NAME_PATTERN.test(request.slot)
      ) {
        throw new SlotRequestError('invalid_request', 'slot name is not a valid primitive name');
      }
      if (!isPlainObject(request.slotContext)) {
        throw new SlotRequestError('invalid_request', 'slot context must be a JSON object');
      }
      const body = JSON.stringify({ slot: request.slot, slotContext: request.slotContext });

      let response: Response;
      try {
        response = await post(endpoint, body, fetchOptions.signal);
      } catch (error) {
        // Let aborts surface as aborts so callers can tell them apart from failures.
        if (fetchOptions.signal?.aborted) throw error;
        throw new SlotRequestError('network', 'slot request failed');
      }
      if (response.status === 204) return { panels: [] };
      if (!response.ok) {
        throw new SlotRequestError(
          'http_status',
          `slot route answered ${response.status}`,
          response.status,
        );
      }
      const read = await readJson(response, false);
      if (!read.ok) {
        const messages: Record<JsonReadError, string> = {
          bad_content_type: 'slot route did not answer with JSON',
          too_large: 'slot response is too large',
          too_deep: 'slot response nests too deeply',
          bad_json: 'slot response is not valid JSON',
        };
        throw new SlotRequestError(read.code, messages[read.code]);
      }
      const result = validateSlotResponse(read.value);
      if (!result.ok) {
        throw new SlotRequestError(
          'invalid_response',
          `slot response is invalid at ${result.path}: ${result.message}`,
        );
      }
      return result.value;
    },

    async submitForm(submission, submitOptions = {}) {
      const key = newIdempotencyKey();
      return submit(formBody(submission, key), submitOptions.signal);
    },

    async pressButton(press, submitOptions = {}) {
      const key = newIdempotencyKey();
      return submit(buttonBody(press, key), submitOptions.signal);
    },

    async submitPageForm(submission, submitOptions = {}) {
      const resumed = submission.idempotencyKey;
      if (resumed !== undefined && !isIdempotencyKey(resumed)) {
        throw new SubmitRequestError('invalid_request', 'idempotencyKey is malformed');
      }
      const key = resumed ?? newIdempotencyKey();
      return submit(pageFormBody(submission, key), submitOptions.signal, pageSubmitEndpoint);
    },

    async fetchPage(request, fetchOptions = {}) {
      try {
        checkPage(request);
      } catch {
        throw new SlotRequestError('invalid_request', 'request names an invalid page');
      }
      const body = JSON.stringify({
        surface: request.surface,
        slug: request.slug,
        pageContext: request.pageContext,
      });
      let response: Response;
      try {
        response = await post(pageEndpoint, body, fetchOptions.signal);
      } catch (error) {
        if (fetchOptions.signal?.aborted) throw error;
        throw new SlotRequestError('network', 'page request failed');
      }
      // Every page this user may not open is the same 404 as one that does not exist.
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new SlotRequestError(
          'http_status',
          `page route answered ${response.status}`,
          response.status,
        );
      }
      const read = await readJson(response, false);
      if (!read.ok) throw new SlotRequestError(read.code, 'page route did not answer valid JSON');
      const panel = pagePanel(read.value, request.slug);
      if (panel === undefined) {
        throw new SlotRequestError('invalid_response', 'page response is invalid');
      }
      return panel;
    },
  };
}

/** Whether `key` is a well-formed idempotency key (32 lower-case hex). */
export function isIdempotencyKey(key: unknown): key is string {
  return typeof key === 'string' && IDEMPOTENCY_KEY_PATTERN.test(key);
}

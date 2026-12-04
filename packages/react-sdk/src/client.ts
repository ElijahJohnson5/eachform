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
  FEATURE_ID_PATTERN,
  FIELD_NAME_PATTERN,
  IDEMPOTENCY_KEY_PATTERN,
  LIMITS,
  PAGE_SLUG_PATTERN,
  PANEL_ID_PATTERN,
  PRIMITIVE_NAME_PATTERN,
  TRIGGER_ID_PATTERN,
} from './protocol.ts';
import type {
  BlockReason,
  ButtonPress,
  CurrentRecord,
  FieldError,
  FormSubmission as FormSubmissionDocument,
  JsonObject,
  JsonValue,
  PageSubmitRequest,
  SlotResponseEnvelope,
  ValidPanel,
} from './protocol.ts';
import type { StepOutcome } from './validate-steps.ts';
import {
  isJsonObject,
  isPlainObject,
  validatePanel,
  validateSlotResponse,
  validateSubmitProblem,
  validateSubmitResponse,
} from './validate.ts';

/** Header the server SDK requires on slot requests. A cross-site form cannot set it (CSRF guard). */
export const EACHFORM_REQUEST_HEADER = 'x-eachform-request';

export const DEFAULT_SLOT_ENDPOINT = '/api/eachform/slots';

/** Default same-origin path of the submit route (forms and action buttons). */
export const DEFAULT_SUBMIT_ENDPOINT = '/api/eachform/submit';

/** Default same-origin path of the page route (`page-response`), used to reload a page. */
export const DEFAULT_PAGE_ENDPOINT = '/api/eachform/pages';

/** Default same-origin path of the page submit route (`page-submit-request`). */
export const DEFAULT_PAGE_SUBMIT_ENDPOINT = '/api/eachform/page-submit';

/** One page by surface and slug, with the route context it was opened with (a hint). */
export interface PageRequest {
  readonly surface: string;
  readonly slug: string;
  readonly pageContext: JsonObject;
}

/**
 * A form submission on a feature page (`page-submit-request`), without the idempotency key the
 * client adds per attempt. Names the page and the form only: the server re-resolves the page
 * for its session and takes the record (and, for a create, its anchor) from its own tree.
 */
export interface PageFormSubmission extends PageRequest {
  readonly feature: string;
  /** The page id (the panel id of the page's panel). */
  readonly pageId: string;
  readonly formId: string;
  readonly values: JsonObject;
  /** With `saveRecord`: the record version the form showed. Left out for `createRecord`. */
  readonly expectedVersion?: number | null;
  /**
   * The key of an earlier attempt to submit again (an incomplete action sequence, ADR-0018), with
   * that attempt's values and `expectedVersion`; a fresh key when left out.
   */
  readonly idempotencyKey?: string;
}

export interface SlotRequest {
  readonly slot: string;
  /**
   * A **hint**, not authorization: the server derives tenant and actor from its session and
   * re-checks every id in here (e.g. that the actor may read `jobId`) before using it.
   */
  readonly slotContext: JsonObject;
}

export interface FetchSlotOptions {
  readonly signal?: AbortSignal;
}

/** Where a submission comes from: the slot and panel it was rendered in. */
interface SubmissionOrigin {
  readonly slot: string;
  readonly slotContext: JsonObject;
  readonly feature: string;
  readonly panelId: string;
}

/**
 * A form submission (`submit-request`, form variant), without the idempotency key the client
 * adds per attempt.
 */
export interface FormSubmission extends SubmissionOrigin {
  readonly formId: string;
  /** Field values by field name: booleans, strings (at most 500 characters) and numbers. */
  readonly values: JsonObject;
  /**
   * With `saveRecord`: the `version` of the record the form showed, or `null` to create it.
   * Left out (`undefined`) when the form saves no record.
   */
  readonly expectedVersion?: number | null;
}

/**
 * A button press (`submit-request`, button variant), without the idempotency key. It names the
 * button only: the server takes the action and its input from its own copy of the tree.
 */
export interface ButtonPressSubmission extends SubmissionOrigin {
  readonly buttonId: string;
}

/**
 * What the browser uses of a non-`200` answer. When the body is a valid `submit-problem` for the
 * answer's status, every member is filled from it; otherwise only `status` is set and the UI
 * shows its own text (`code` is then absent). Texts are protocol `message` strings, shown as text.
 */
export interface SubmitProblem {
  /** The HTTP status. */
  readonly status: number;
  readonly code?: string;
  readonly title?: string;
  readonly detail?: string;
  readonly traceId?: string;
  readonly diagnosticId?: string;
  /** Field errors (`invalid_values`). */
  readonly fieldErrors: readonly FieldError[];
  /** Guard denials that blocked the action (`action_blocked`). */
  readonly reasons: readonly BlockReason[];
  /**
   * The refreshed panel, validated: absent when the server sent none, `null` when the panel no
   * longer renders. Check that it is the same feature and panel before showing it.
   */
  readonly panel?: ValidPanel | null;
  /** `sequence_incomplete` (ADR-0018): what is known about the form's action sequence. */
  readonly outcome?: 'partial' | 'unresolved';
  readonly steps?: readonly StepOutcome[];
}

export type SubmitOutcome =
  /**
   * Done (`submit-response`). `panel` is the refreshed panel, already validated; `null` when it
   * no longer renders for this user; `undefined` when the answer was not a valid
   * `submit-response` (the change was accepted: reload the slot).
   */
  | {
      readonly kind: 'ok';
      readonly panel: ValidPanel | null | undefined;
      readonly idempotencyKey: string;
    }
  /**
   * `version_conflict` (409): the record changed since it was loaded. `current` is the stored
   * record's version and body (`null` if it is gone); `problem.panel` shows it when sent.
   */
  | {
      readonly kind: 'conflict';
      readonly current: CurrentRecord | null;
      readonly problem: SubmitProblem;
      readonly idempotencyKey: string;
    }
  /** Any other refusal (422 `invalid_values`, 403, `action_blocked`, 5xx after the retry, ...). */
  | { readonly kind: 'rejected'; readonly problem: SubmitProblem; readonly idempotencyKey: string };

export interface SubmitOptions {
  readonly signal?: AbortSignal;
}

export interface EachformBrowserClient {
  /** Resolves the panels for a slot. Rejects with {@link SlotRequestError} on any failure. */
  fetchSlot(request: SlotRequest, options?: FetchSlotOptions): Promise<SlotResponseEnvelope>;
  /**
   * Submits a form. Each call is one submit attempt with a fresh idempotency key; the client
   * retries a network failure or a 502/503/504 once with the **same** key. Resolves with the
   * outcome; rejects with {@link SubmitRequestError} when no answer could be read. Optional so a
   * custom slot-only client keeps working: forms then report that they cannot submit.
   */
  submitForm?(submission: FormSubmission, options?: SubmitOptions): Promise<SubmitOutcome>;
  /** Presses an action button; same key, retry and outcome rules as {@link submitForm}. */
  pressButton?(press: ButtonPressSubmission, options?: SubmitOptions): Promise<SubmitOutcome>;
  /**
   * Submits a form of a feature page to the page submit route; same key, retry and outcome
   * rules as {@link submitForm}.
   */
  submitPageForm?(submission: PageFormSubmission, options?: SubmitOptions): Promise<SubmitOutcome>;
  /**
   * Loads one page again through the page route: its validated panel, or `null` when the page
   * does not exist for this user (404). Rejects with {@link SlotRequestError} on any other
   * failure.
   */
  fetchPage?(request: PageRequest, options?: FetchSlotOptions): Promise<ValidPanel | null>;
}

export interface BrowserClientOptions {
  /** Same-origin path of the slot route. Absolute URLs are rejected. */
  readonly endpoint?: string;
  /** Same-origin path of the submit route (default `/api/eachform/submit`). */
  readonly submitEndpoint?: string;
  /** Same-origin path of the page route (default `/api/eachform/pages`). */
  readonly pageEndpoint?: string;
  /** Same-origin path of the page submit route (default `/api/eachform/page-submit`). */
  readonly pageSubmitEndpoint?: string;
  /** Custom `fetch` (tests, instrumentation). Defaults to the global one at call time. */
  readonly fetch?: typeof globalThis.fetch;
  /** Wait before the one automatic retry of a submit attempt (default 300 ms). */
  readonly retryDelayMs?: number;
}

export type SlotRequestErrorCode =
  | 'invalid_request'
  | 'network'
  | 'http_status'
  | 'bad_content_type'
  | 'too_large'
  | 'too_deep'
  | 'bad_json'
  | 'invalid_response';

export class SlotRequestError extends Error {
  readonly code: SlotRequestErrorCode;
  /** HTTP status, for `http_status`. */
  readonly status: number | undefined;

  constructor(code: SlotRequestErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'SlotRequestError';
    this.code = code;
    this.status = status;
  }
}

export type SubmitRequestErrorCode =
  /** The submission itself is malformed, over 16 KiB or nested deeper than 16; nothing was sent. */
  | 'invalid_request'
  | 'too_large'
  /** No answer, also after the automatic retry. The values are kept for another attempt. */
  | 'network'
  /** A success answer that is not a JSON panel. */
  | 'bad_content_type'
  | 'too_deep'
  | 'bad_json';

export class SubmitRequestError extends Error {
  readonly code: SubmitRequestErrorCode;

  constructor(code: SubmitRequestErrorCode, message: string) {
    super(message);
    this.name = 'SubmitRequestError';
    this.code = code;
  }
}

/** A path on the page's own origin: starts with one `/`, no scheme, host or backslash tricks. */
function assertSameOriginPath(endpoint: string, example: string): void {
  if (
    !endpoint.startsWith('/') ||
    endpoint.startsWith('//') ||
    endpoint.includes('\\') ||
    // oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
    /[\u0000-\u001F\u007F]/.test(endpoint)
  ) {
    throw new TypeError(`eachform: endpoints must be same-origin paths such as "${example}"`);
  }
}

const encoder = new TextEncoder();

const OPEN_BRACE = 0x7b;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACE = 0x7d;
const CLOSE_BRACKET = 0x5d;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;

/**
 * Whether JSON text nests arrays and objects deeper than `max` (a top-level object is depth 1),
 * counting brackets outside strings. The protocol's `limits` stage, run before parsing.
 */
export function exceedsDepth(text: string, max: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (inString) {
      if (code === BACKSLASH) i += 1;
      else if (code === QUOTE) inString = false;
    } else if (code === QUOTE) {
      inString = true;
    } else if (code === OPEN_BRACE || code === OPEN_BRACKET) {
      depth += 1;
      if (depth > max) return true;
    } else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
      depth -= 1;
    }
  }
  return false;
}

type JsonReadError = 'bad_content_type' | 'too_large' | 'too_deep' | 'bad_json';

/**
 * Reads a JSON body under the slot-response limits (1 MiB, depth 64), checked before parsing.
 * `problem` also accepts `application/problem+json`.
 */
async function readJson(
  response: Response,
  problem: boolean,
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: JsonReadError }
> {
  const type = response.headers.get('content-type') ?? '';
  const pattern = problem
    ? /^application\/(problem\+)?json\s*(;|$)/i
    : /^application\/json\s*(;|$)/i;
  if (!pattern.test(type)) return { ok: false, code: 'bad_content_type' };
  const text = await response.text();
  if (
    text.length > LIMITS.maxResponseBytes ||
    encoder.encode(text).byteLength > LIMITS.maxResponseBytes
  ) {
    return { ok: false, code: 'too_large' };
  }
  if (exceedsDepth(text, LIMITS.maxResponseDepth)) return { ok: false, code: 'too_deep' };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, code: 'bad_json' };
  }
}

/** 128 random bits as 32 lower-case hex characters, from the platform CSPRNG. */
export function newIdempotencyKey(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The problem the browser uses for a non-`200` answer with `body`: the validated
 * `submit-problem` when the body is one and its `status` is the answer's; otherwise just the
 * status (the UI then shows its own text).
 */
export function parseProblem(status: number, body: unknown): SubmitProblem {
  const result = validateSubmitProblem(body);
  if (!result.ok || result.value.status !== status) {
    return { status, fieldErrors: [], reasons: [] };
  }
  const problem = result.value;
  return {
    status,
    code: problem.code,
    title: problem.title,
    detail: problem.detail,
    traceId: problem.traceId,
    ...(problem.diagnosticId === undefined ? {} : { diagnosticId: problem.diagnosticId }),
    fieldErrors: problem.errors ?? [],
    reasons: problem.reasons ?? [],
    ...(problem.panel === undefined ? {} : { panel: problem.panel }),
    ...(problem.outcome === undefined ? {} : { outcome: problem.outcome }),
    ...(problem.steps === undefined ? {} : { steps: problem.steps }),
  };
}

function codePoints(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/** A submitted value: a boolean, a finite number or a well-formed string of <= 500 code points. */
function isSubmittedValue(value: JsonValue | undefined): value is string | number | boolean {
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    codePoints(value) <= LIMITS.maxSubmittedStringLength
  );
}

/** `values` as the protocol's submitted values, or `null` if any entry is not one. */
function submittedValues(values: unknown): Record<string, string | number | boolean> | null {
  if (!isJsonObject(values)) return null;
  const entries = Object.entries(values);
  if (entries.length > LIMITS.maxSubmittedValues) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [name, value] of entries) {
    if (!FIELD_NAME_PATTERN.test(name) || !isSubmittedValue(value)) return null;
    out[name] = value;
  }
  return out;
}

const isTriggerId = (id: unknown): id is string =>
  typeof id === 'string' && id.length <= LIMITS.maxIdLength && TRIGGER_ID_PATTERN.test(id);

function checkOrigin(origin: SubmissionOrigin): void {
  if (
    typeof origin.slot !== 'string' ||
    origin.slot.length > LIMITS.maxPrimitiveNameLength ||
    !PRIMITIVE_NAME_PATTERN.test(origin.slot) ||
    !isJsonObject(origin.slotContext) ||
    typeof origin.feature !== 'string' ||
    origin.feature.length > LIMITS.maxIdLength ||
    !FEATURE_ID_PATTERN.test(origin.feature) ||
    typeof origin.panelId !== 'string' ||
    origin.panelId.length > LIMITS.maxIdLength ||
    !PANEL_ID_PATTERN.test(origin.panelId)
  ) {
    throw new SubmitRequestError('invalid_request', 'submission names an invalid slot or panel');
  }
}

function formBody(submission: FormSubmission, idempotencyKey: string): FormSubmissionDocument {
  checkOrigin(submission);
  const { expectedVersion } = submission;
  const values = submittedValues(submission.values);
  if (
    !isTriggerId(submission.formId) ||
    values === null ||
    !(
      expectedVersion === undefined ||
      expectedVersion === null ||
      (Number.isSafeInteger(expectedVersion) && expectedVersion >= 1)
    )
  ) {
    throw new SubmitRequestError('invalid_request', 'form submission is malformed');
  }
  return {
    slot: submission.slot,
    slotContext: submission.slotContext,
    feature: submission.feature,
    panelId: submission.panelId,
    formId: submission.formId,
    values,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
    idempotencyKey,
  };
}

const isSlug = (slug: unknown): slug is string =>
  typeof slug === 'string' && slug.length <= LIMITS.maxSlugLength && PAGE_SLUG_PATTERN.test(slug);

function checkPage(request: PageRequest): void {
  if (
    typeof request.surface !== 'string' ||
    request.surface.length > LIMITS.maxPrimitiveNameLength ||
    !PRIMITIVE_NAME_PATTERN.test(request.surface) ||
    !isSlug(request.slug) ||
    !isJsonObject(request.pageContext)
  ) {
    throw new SubmitRequestError('invalid_request', 'request names an invalid page');
  }
}

function pageFormBody(submission: PageFormSubmission, idempotencyKey: string): PageSubmitRequest {
  checkPage(submission);
  const { expectedVersion } = submission;
  const values = submittedValues(submission.values);
  if (
    typeof submission.feature !== 'string' ||
    submission.feature.length > LIMITS.maxIdLength ||
    !FEATURE_ID_PATTERN.test(submission.feature) ||
    typeof submission.pageId !== 'string' ||
    submission.pageId.length > LIMITS.maxIdLength ||
    !PANEL_ID_PATTERN.test(submission.pageId) ||
    !isTriggerId(submission.formId) ||
    values === null ||
    !(
      expectedVersion === undefined ||
      expectedVersion === null ||
      (Number.isSafeInteger(expectedVersion) && expectedVersion >= 1)
    )
  ) {
    throw new SubmitRequestError('invalid_request', 'page form submission is malformed');
  }
  return {
    surface: submission.surface,
    slug: submission.slug,
    pageContext: submission.pageContext,
    feature: submission.feature,
    pageId: submission.pageId,
    formId: submission.formId,
    values,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
    idempotencyKey,
  };
}

/** The validated panel of a `page-response` body for `slug`, or `undefined`. */
function pagePanel(value: unknown, slug: string): ValidPanel | undefined {
  if (!isPlainObject(value) || Object.keys(value).length !== 1) return undefined;
  const page = value['page'];
  if (!isPlainObject(page) || page['slug'] !== slug) return undefined;
  const result = validatePanel(page['panel']);
  return result.ok ? result.value : undefined;
}

function buttonBody(press: ButtonPressSubmission, idempotencyKey: string): ButtonPress {
  checkOrigin(press);
  if (!isTriggerId(press.buttonId)) {
    throw new SubmitRequestError('invalid_request', 'button press is malformed');
  }
  return {
    slot: press.slot,
    slotContext: press.slotContext,
    feature: press.feature,
    panelId: press.panelId,
    buttonId: press.buttonId,
    idempotencyKey,
  };
}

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

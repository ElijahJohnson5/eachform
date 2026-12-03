/**
 * Browser client for the host's same-origin routes: the slot route (`slot-response`,
 * protocol/README.md) and the submit route for forms and action buttons (Phase 2 draft §4).
 *
 * The browser only ever talks to the host app, with the host's own session cookie. It never sees
 * runtime URLs or credentials: the host server resolves tenant and actor from its session, asks
 * the runtime, resolves resource data, and returns renderable panels. A submission carries no
 * identity and no tree: the server re-resolves the slot and finds the form or button itself.
 */

import {
  DRAFT_LIMITS,
  FIELD_NAME_PATTERN,
  FORM_ID_PATTERN,
  IDEMPOTENCY_KEY_PATTERN,
} from './draft.ts';
import type { ActionTriggerBody, FormSubmitBody } from './draft.ts';
import {
  FEATURE_ID_PATTERN,
  LIMITS,
  PANEL_ID_PATTERN,
  PRIMITIVE_NAME_PATTERN,
} from './protocol.ts';
import type { JsonObject, SlotResponseEnvelope } from './protocol.ts';
import { isJsonObject, isMessage, isPlainObject, validateSlotResponse } from './validate.ts';

/** Header the server SDK requires on slot requests. A cross-site form cannot set it (CSRF guard). */
export const ADAPTIVE_REQUEST_HEADER = 'x-adaptive-request';

export const DEFAULT_SLOT_ENDPOINT = '/api/adaptive/slots';

/** Default same-origin path of the submit route (forms and action buttons). */
export const DEFAULT_SUBMIT_ENDPOINT = '/api/adaptive/submit';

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

/** A form submission (draft §4), without the idempotency key the client adds per attempt. */
export interface FormSubmission extends SubmissionOrigin {
  readonly formId: string;
  /** Field values by field name. */
  readonly values: JsonObject;
  /** Version of the record being saved, or `null` when there is none yet. */
  readonly expectedVersion: number | null;
}

/** A button's action trigger, without the idempotency key the client adds per attempt. */
export interface ActionTrigger extends SubmissionOrigin {
  readonly action: string;
  /** JSON pointer of the button in the panel's tree, e.g. `/root/children/2`. */
  readonly trigger: string;
}

/** A field-level error from a problem-details response. */
export interface FieldProblem {
  /** The form field it belongs to. */
  readonly field: string;
  /** Text for the user (protocol `message` rules), when the server sent one. */
  readonly message?: string;
}

/**
 * The parts of an RFC 9457 problem-details response the browser shows. Every text is checked
 * against the protocol `message` rules and dropped otherwise; it is rendered as text only.
 */
export interface SubmitProblem {
  readonly status: number;
  readonly title?: string;
  readonly detail?: string;
  readonly code?: string;
  readonly fieldErrors: readonly FieldProblem[];
}

export type SubmitOutcome =
  /** Done. `panel` is the refreshed panel (validate it with `validatePanel` before use). */
  | { readonly kind: 'ok'; readonly panel: unknown; readonly idempotencyKey: string }
  /** The record changed since it was loaded (409); `record` is the current one, if sent. */
  | {
      readonly kind: 'conflict';
      readonly record: JsonObject | null;
      readonly problem: SubmitProblem;
      readonly idempotencyKey: string;
    }
  /** Any other refusal (422 validation, 403, 5xx after the retry, ...). */
  | { readonly kind: 'rejected'; readonly problem: SubmitProblem; readonly idempotencyKey: string };

export interface SubmitOptions {
  readonly signal?: AbortSignal;
}

export interface AdaptiveBrowserClient {
  /** Resolves the panels for a slot. Rejects with {@link SlotRequestError} on any failure. */
  fetchSlot(request: SlotRequest, options?: FetchSlotOptions): Promise<SlotResponseEnvelope>;
  /**
   * Submits a form. Each call is one submit attempt with a fresh idempotency key; the client
   * retries a network failure or a 502/503/504 once with the **same** key. Resolves with the
   * outcome; rejects with {@link SubmitRequestError} when no answer could be read. Optional so a
   * custom slot-only client keeps working: forms then report that they cannot submit.
   */
  submitForm?(submission: FormSubmission, options?: SubmitOptions): Promise<SubmitOutcome>;
  /** Triggers a button's action; same key, retry and outcome rules as {@link submitForm}. */
  triggerAction?(trigger: ActionTrigger, options?: SubmitOptions): Promise<SubmitOutcome>;
}

export interface BrowserClientOptions {
  /** Same-origin path of the slot route. Absolute URLs are rejected. */
  readonly endpoint?: string;
  /** Same-origin path of the submit route (default `/api/adaptive/submit`). */
  readonly submitEndpoint?: string;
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
  /** The submission itself is malformed or over 16 KiB; nothing was sent. */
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
    throw new TypeError(`adaptive: endpoints must be same-origin paths such as "${example}"`);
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

/** At most this many field errors are read from one problem response. */
const MAX_FIELD_PROBLEMS = DRAFT_LIMITS.maxFormFields;

/** `/values/<field>` (a JSON pointer into the submit body) or a bare field name. */
function problemField(entry: Readonly<Record<string, unknown>>): string | undefined {
  const field = entry['field'];
  if (typeof field === 'string' && FIELD_NAME_PATTERN.test(field)) return field;
  const pointer = entry['pointer'];
  if (typeof pointer !== 'string') return undefined;
  const match = /^\/values\/([a-z][a-zA-Z0-9]{0,31})$/.exec(pointer);
  return match?.[1];
}

/**
 * Problem details (RFC 9457) as far as the browser uses them: `title`, `detail`, `code` and
 * field errors in `errors: [{ field | pointer: "/values/<field>", message }]` (**tentative**:
 * the draft names problem details without fixing the field-error shape). Anything else, or any
 * text that breaks the `message` rules, is ignored.
 */
export function parseProblem(status: number, body: unknown): SubmitProblem {
  if (!isPlainObject(body)) return { status, fieldErrors: [] };
  const text = (key: string): { readonly [key: string]: string } => {
    const value = body[key];
    return isMessage(value) && value.length > 0 ? { [key]: value } : {};
  };
  const code = body['code'];
  const fieldErrors: FieldProblem[] = [];
  const errors = body['errors'];
  if (Array.isArray(errors)) {
    for (const entry of errors.slice(0, MAX_FIELD_PROBLEMS)) {
      if (!isPlainObject(entry)) continue;
      const field = problemField(entry);
      if (field === undefined) continue;
      const message = entry['message'];
      fieldErrors.push(isMessage(message) && message.length > 0 ? { field, message } : { field });
    }
  }
  return {
    status,
    ...text('title'),
    ...text('detail'),
    ...(typeof code === 'string' && /^[a-z][a-z0-9_.-]{0,63}$/.test(code) ? { code } : {}),
    fieldErrors,
  };
}

function checkOrigin(origin: SubmissionOrigin): void {
  if (
    typeof origin.slot !== 'string' ||
    origin.slot.length > LIMITS.maxPrimitiveNameLength ||
    !PRIMITIVE_NAME_PATTERN.test(origin.slot) ||
    !isPlainObject(origin.slotContext) ||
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

function formBody(submission: FormSubmission, idempotencyKey: string): FormSubmitBody {
  checkOrigin(submission);
  const { expectedVersion } = submission;
  if (
    typeof submission.formId !== 'string' ||
    submission.formId.length > LIMITS.maxIdLength ||
    !FORM_ID_PATTERN.test(submission.formId) ||
    !isJsonObject(submission.values) ||
    !Object.keys(submission.values).every((name) => FIELD_NAME_PATTERN.test(name)) ||
    !(expectedVersion === null || (Number.isSafeInteger(expectedVersion) && expectedVersion >= 1))
  ) {
    throw new SubmitRequestError('invalid_request', 'form submission is malformed');
  }
  return {
    slot: submission.slot,
    slotContext: submission.slotContext,
    feature: submission.feature,
    panelId: submission.panelId,
    formId: submission.formId,
    values: submission.values,
    expectedVersion,
    idempotencyKey,
  };
}

function actionBody(trigger: ActionTrigger, idempotencyKey: string): ActionTriggerBody {
  checkOrigin(trigger);
  if (
    typeof trigger.action !== 'string' ||
    trigger.action.length > LIMITS.maxPrimitiveNameLength ||
    !PRIMITIVE_NAME_PATTERN.test(trigger.action) ||
    typeof trigger.trigger !== 'string' ||
    !/^\/root(\/[A-Za-z0-9]+){0,64}$/.test(trigger.trigger)
  ) {
    throw new SubmitRequestError('invalid_request', 'action trigger is malformed');
  }
  return {
    slot: trigger.slot,
    slotContext: trigger.slotContext,
    feature: trigger.feature,
    panelId: trigger.panelId,
    action: trigger.action,
    trigger: trigger.trigger,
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

export function createBrowserClient(options: BrowserClientOptions = {}): AdaptiveBrowserClient {
  const endpoint = options.endpoint ?? DEFAULT_SLOT_ENDPOINT;
  assertSameOriginPath(endpoint, DEFAULT_SLOT_ENDPOINT);
  const submitEndpoint = options.submitEndpoint ?? DEFAULT_SUBMIT_ENDPOINT;
  assertSameOriginPath(submitEndpoint, DEFAULT_SUBMIT_ENDPOINT);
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
        [ADAPTIVE_REQUEST_HEADER]: '1',
      },
      body,
    };
    if (signal) init.signal = signal;
    return (customFetch ?? globalThis.fetch)(url, init);
  };

  /** One submit attempt: one key, at most one automatic retry with that same key. */
  const submit = async (
    body: FormSubmitBody | ActionTriggerBody,
    signal: AbortSignal | undefined,
  ): Promise<SubmitOutcome> => {
    const { idempotencyKey } = body;
    const text = JSON.stringify(body);
    if (encoder.encode(text).byteLength > DRAFT_LIMITS.maxSubmitBytes) {
      throw new SubmitRequestError('too_large', 'submission is larger than 16 KiB');
    }
    /** One request; `undefined` for a network failure (an abort is rethrown). */
    const send = async (): Promise<Response | undefined> => {
      try {
        return await post(submitEndpoint, text, signal);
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
      if (!read.ok) throw new SubmitRequestError(read.code, 'submit route did not answer a panel');
      // The draft returns "the refreshed panel"; accept it bare or as `{ panel }`.
      const value = read.value;
      const panel =
        isPlainObject(value) && Object.keys(value).length === 1 && Object.hasOwn(value, 'panel')
          ? value['panel']
          : value;
      return { kind: 'ok', panel, idempotencyKey };
    }
    const read = await readJson(response, true);
    const parsed = read.ok ? read.value : null;
    const problem = parseProblem(response.status, parsed);
    if (response.status === 409) {
      const record = isPlainObject(parsed) ? parsed['record'] : undefined;
      return {
        kind: 'conflict',
        record: isJsonObject(record) ? record : null,
        problem,
        idempotencyKey,
      };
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

    async triggerAction(trigger, submitOptions = {}) {
      const key = newIdempotencyKey();
      return submit(actionBody(trigger, key), submitOptions.signal);
    },
  };
}

/** Whether `key` is a well-formed idempotency key (32 lower-case hex). */
export function isIdempotencyKey(key: unknown): key is string {
  return typeof key === 'string' && IDEMPOTENCY_KEY_PATTERN.test(key);
}

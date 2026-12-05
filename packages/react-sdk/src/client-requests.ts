// Request bodies and response reading of the browser client: same-origin endpoint checks,
// bounded JSON reads, idempotency keys, problems and the submit and page bodies.

import { SubmitRequestError } from './client-types.ts';
import type {
  ButtonPressSubmission,
  FormSubmission,
  PageFormSubmission,
  PageRequest,
  SubmissionOrigin,
  SubmitProblem,
} from './client-types.ts';
import {
  FEATURE_ID_PATTERN,
  FIELD_NAME_PATTERN,
  LIMITS,
  MESSAGE_PATTERN,
  PAGE_SLUG_PATTERN,
  PANEL_ID_PATTERN,
  PRIMITIVE_NAME_PATTERN,
  RECORD_ID_PATTERN,
  TRIGGER_ID_PATTERN,
} from './protocol.ts';
import type {
  ButtonPress,
  FormSubmission as FormSubmissionDocument,
  JsonObject,
  JsonValue,
  PageSubmitRequest,
  ValidPanel,
} from './protocol.ts';
import { codePointLength } from './validate-primitives.ts';
import { isJsonObject, isPlainObject, validatePanel, validateSubmitProblem } from './validate.ts';

export function assertSameOriginPath(endpoint: string, example: string): void {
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

export const encoder: TextEncoder = new TextEncoder();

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

export type JsonReadError = 'bad_content_type' | 'too_large' | 'too_deep' | 'bad_json';

/**
 * Reads a JSON body under the slot-response limits (1 MiB, depth 64), checked before parsing.
 * `problem` also accepts `application/problem+json`.
 */
export async function readJson(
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

/** A submitted value type (`null` clears a stored date, amount or reference, ADR-0035). */
type Submitted = string | number | boolean | null;

/**
 * A submitted value: `null`, a boolean, a finite number or a well-formed string of at most
 * 10,000 code points (a text area's most).
 */
function isSubmittedValue(value: JsonValue | undefined): value is Submitted {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    codePoints(value) <= LIMITS.maxSubmittedStringLength
  );
}

/** `values` as the protocol's submitted values, or `null` if any entry is not one. */
function submittedValues(values: unknown): Record<string, Submitted> | null {
  if (!isJsonObject(values)) return null;
  const entries = Object.entries(values);
  if (entries.length > LIMITS.maxSubmittedValues) return null;
  const out: Record<string, Submitted> = {};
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

export function formBody(
  submission: FormSubmission,
  idempotencyKey: string,
): FormSubmissionDocument {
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

export function checkPage(request: PageRequest): void {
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

export function pageFormBody(
  submission: PageFormSubmission,
  idempotencyKey: string,
): PageSubmitRequest {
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
    ) ||
    !validMove(submission.move, values)
  ) {
    throw new SubmitRequestError('invalid_request', 'page form submission is malformed');
  }
  const { move } = submission;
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
    ...(move === undefined ? {} : { move: { record: move.record, to: move.to } }),
  };
}

/** A board move names a record id and an option value, and sends no values. */
function validMove(move: PageFormSubmission['move'], values: JsonObject): boolean {
  if (move === undefined) return true;
  return (
    isPlainObject(move) &&
    typeof move.record === 'string' &&
    RECORD_ID_PATTERN.test(move.record) &&
    typeof move.to === 'string' &&
    move.to.length > 0 &&
    codePointLength(move.to) <= LIMITS.maxOptionValueLength &&
    MESSAGE_PATTERN.test(move.to) &&
    Object.keys(values).length === 0
  );
}

/** The validated panel of a `page-response` body for `slug`, or `undefined`. */
export function pagePanel(value: unknown, slug: string): ValidPanel | undefined {
  if (!isPlainObject(value) || Object.keys(value).length !== 1) return undefined;
  const page = value['page'];
  if (!isPlainObject(page) || page['slug'] !== slug) return undefined;
  const result = validatePanel(page['panel']);
  return result.ok ? result.value : undefined;
}

export function buttonBody(press: ButtonPressSubmission, idempotencyKey: string): ButtonPress {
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

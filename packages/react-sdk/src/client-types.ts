// Endpoints, request and outcome shapes, options and errors of the browser client.

import type {
  BlockReason,
  CurrentRecord,
  FieldError,
  JsonObject,
  SlotResponseEnvelope,
  ValidPanel,
} from './protocol.ts';
import type { StepOutcome } from './validate-steps.ts';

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
  readonly idempotencyKey?: string /**
   * A board move (ADR-0037): `formId` names the board, `values` is empty and `expectedVersion`
   * is the card's record version. `record` is a hint the server accepts only for a card the board
   * shows this user now.
   */;
  readonly move?: { readonly record: string; readonly to: string };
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
export interface SubmissionOrigin {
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
      /** What the form says instead of "Saved." (a preview client: nothing was saved). */
      readonly message?: string;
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

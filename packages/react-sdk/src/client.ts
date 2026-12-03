/**
 * Browser client for the host's same-origin slot route (`slot-response`, protocol/README.md).
 *
 * The browser only ever talks to the host app, with the host's own session cookie. It never sees
 * runtime URLs or credentials: the host server resolves tenant and actor from its session, asks
 * the runtime, resolves resource data, and returns renderable panels.
 */

import { LIMITS, PRIMITIVE_NAME_PATTERN } from './protocol.ts';
import type { JsonObject, SlotResponseEnvelope } from './protocol.ts';
import { isPlainObject, validateSlotResponse } from './validate.ts';

/** Header the server SDK requires on slot requests. A cross-site form cannot set it (CSRF guard). */
export const ADAPTIVE_REQUEST_HEADER = 'x-adaptive-request';

export const DEFAULT_SLOT_ENDPOINT = '/api/adaptive/slots';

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

export interface AdaptiveBrowserClient {
  /** Resolves the panels for a slot. Rejects with {@link SlotRequestError} on any failure. */
  fetchSlot(request: SlotRequest, options?: FetchSlotOptions): Promise<SlotResponseEnvelope>;
}

export interface BrowserClientOptions {
  /** Same-origin path of the host route. Absolute URLs are rejected. */
  readonly endpoint?: string;
  /** Custom `fetch` (tests, instrumentation). Defaults to the global one at call time. */
  readonly fetch?: typeof globalThis.fetch;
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

/** A path on the page's own origin: starts with one `/`, no scheme, host or backslash tricks. */
function assertSameOriginPath(endpoint: string): void {
  if (
    !endpoint.startsWith('/') ||
    endpoint.startsWith('//') ||
    endpoint.includes('\\') ||
    // oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
    /[\u0000-\u001F\u007F]/.test(endpoint)
  ) {
    throw new TypeError(
      'adaptive: the slot endpoint must be a same-origin path such as "/api/adaptive/slots"',
    );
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

export function createBrowserClient(options: BrowserClientOptions = {}): AdaptiveBrowserClient {
  const endpoint = options.endpoint ?? DEFAULT_SLOT_ENDPOINT;
  assertSameOriginPath(endpoint);
  const customFetch = options.fetch;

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
      if (fetchOptions.signal) init.signal = fetchOptions.signal;

      let response: Response;
      try {
        response = await (customFetch ?? globalThis.fetch)(endpoint, init);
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
      const type = response.headers.get('content-type') ?? '';
      if (!/^application\/json\s*(;|$)/i.test(type)) {
        throw new SlotRequestError('bad_content_type', 'slot route did not answer with JSON');
      }
      const text = await response.text();
      if (
        text.length > LIMITS.maxResponseBytes ||
        encoder.encode(text).byteLength > LIMITS.maxResponseBytes
      ) {
        throw new SlotRequestError('too_large', 'slot response is too large');
      }
      if (exceedsDepth(text, LIMITS.maxResponseDepth)) {
        throw new SlotRequestError('too_deep', 'slot response nests too deeply');
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new SlotRequestError('bad_json', 'slot response is not valid JSON');
      }
      const result = validateSlotResponse(parsed);
      if (!result.ok) {
        throw new SlotRequestError(
          'invalid_response',
          `slot response is invalid at ${result.path}: ${result.message}`,
        );
      }
      return result.value;
    },
  };
}

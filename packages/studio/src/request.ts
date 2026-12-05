// The browser side of the host's Studio relay (`<endpoint>/...`): same-origin requests bound to
// the organization and user Studio was opened for. Tenant and actor are never sent; the relay
// takes them from the host session.

import { EACHFORM_REQUEST_HEADER } from '@eachform/react';

/** The relay's binding header (`STUDIO_INSTANCE_HEADER` in `@eachform/server/studio`). */
export const INSTANCE_HEADER = 'x-eachform-studio-instance';
export const CONTEXT_CHANGED = 'studio_context_changed';
export const PUBLISHER_REQUIRED = 'studio_publisher_required';

/** Product-language messages for the relay's own refusals (control-plane refusals bring theirs). */
const MESSAGES: Readonly<Record<string, string>> = {
  studio_author_required: 'Your current session needs administrator access.',
  studio_not_enabled: 'Your organization has not been enabled for Studio.',
  studio_not_configured: 'Customizing isn’t set up in this app yet.',
  studio_unavailable: 'Studio can’t reach the service right now.',
  [PUBLISHER_REQUIRED]: 'Only someone who can publish for your organization can do that.',
  not_found: 'That is unavailable in your organization.',
  studio_busy: 'Studio is busy right now. Try again in a moment.',
  turn_running: 'Studio is still working on a change. Wait for it to finish, or stop it.',
  bad_request: 'Studio could not send that request. Reload Studio and try again.',
  [CONTEXT_CHANGED]: 'Your organization changed in another tab. Reload Studio to continue.',
};

/** Where Studio sends requests and the binding it sends with them. */
export interface StudioClient {
  /** The host's same-origin Studio route, e.g. `/api/eachform/studio`. */
  readonly endpoint: string;
  /** The instance id for this tenant and actor, once known. */
  readonly instance: string | null;
}

export class StudioRequestError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: unknown;

  constructor(code: string, status: number, message?: string, details?: unknown) {
    super(message ?? MESSAGES[code] ?? 'Studio could not complete the request. Try again.');
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface RequestOptions {
  readonly signal?: AbortSignal;
  readonly body?: Readonly<Record<string, unknown>>;
  /** `text/event-stream` to ask for a turn's events. */
  readonly accept?: string;
  /** The last event already seen, when reattaching to a turn's events. */
  readonly lastEventId?: number;
}

/**
 * One raw relay request with Studio's binding headers. A network failure is
 * `studio_unavailable` (status 0); an abort rethrows.
 */
export async function relayFetch(
  client: StudioClient,
  path: string,
  method: 'GET' | 'POST',
  options: RequestOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = { [EACHFORM_REQUEST_HEADER]: '1' };
  if (client.instance !== null) headers[INSTANCE_HEADER] = client.instance;
  if (options.body) headers['content-type'] = 'application/json';
  if (options.accept) headers['accept'] = options.accept;
  if (options.lastEventId) headers['last-event-id'] = String(options.lastEventId);
  try {
    return await fetch(`${client.endpoint}/${path}`, {
      method,
      credentials: 'same-origin',
      headers,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new StudioRequestError('studio_unavailable', 0);
  }
}

/** The error a refused or failed answer stands for (its body already read). */
export function errorOf(status: number, body: unknown, ok = false): StudioRequestError {
  const code =
    isRecord(body) && typeof body['code'] === 'string'
      ? body['code']
      : ok
        ? 'studio_unavailable'
        : '';
  const message =
    status === 409 && isRecord(body) && typeof body['message'] === 'string'
      ? body['message']
      : undefined;
  return new StudioRequestError(
    code,
    status,
    message,
    isRecord(body) ? body['details'] : undefined,
  );
}

/**
 * One relay request. A refusal (409 with a code and message from the control plane) becomes a
 * `StudioRequestError` carrying that message, which is product language meant for the admin.
 * A network failure is `studio_unavailable` (status 0).
 */
export async function studioRequest<T>(
  client: StudioClient,
  path: string,
  method: 'GET' | 'POST',
  read: (value: unknown) => T | undefined,
  options: RequestOptions = {},
): Promise<T> {
  const response = await relayFetch(client, path, method, options);
  const body: unknown = await response.json().catch(() => undefined);
  const result = response.ok ? read(body) : undefined;
  if (result === undefined) throw errorOf(response.status, body, response.ok);
  return result;
}

/** The message to show for any failure. */
export function problemText(error: unknown): string {
  return error instanceof Error && error.message !== ''
    ? error.message
    : 'Studio could not complete the request. Try again.';
}

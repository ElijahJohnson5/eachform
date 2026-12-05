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
  readonly body?: Readonly<Record<string, string | number>>;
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
  const headers: Record<string, string> = { [EACHFORM_REQUEST_HEADER]: '1' };
  if (client.instance !== null) headers[INSTANCE_HEADER] = client.instance;
  if (options.body) headers['content-type'] = 'application/json';
  let response: Response;
  try {
    response = await fetch(`${client.endpoint}/${path}`, {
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
  const body: unknown = await response.json().catch(() => undefined);
  const result = response.ok ? read(body) : undefined;
  if (result === undefined) {
    const code =
      isRecord(body) && typeof body['code'] === 'string'
        ? body['code']
        : response.ok
          ? 'studio_unavailable'
          : '';
    const message =
      response.status === 409 && isRecord(body) && typeof body['message'] === 'string'
        ? body['message']
        : undefined;
    throw new StudioRequestError(
      code,
      response.status,
      message,
      isRecord(body) ? body['details'] : undefined,
    );
  }
  return result;
}

/** The message to show for any failure. */
export function problemText(error: unknown): string {
  return error instanceof Error && error.message !== ''
    ? error.message
    : 'Studio could not complete the request. Try again.';
}

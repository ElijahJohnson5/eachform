// The browser side of the host's Studio relay (`<endpoint>/...`): same-origin requests
// bound to the organization and user the page was rendered for. Tenant and actor are never sent;
// the relay takes them from the host session.

import { EACHFORM_REQUEST_HEADER } from '@eachform/react';

export const CONTEXT_CHANGED = 'studio_context_changed';
const MESSAGES: Readonly<Record<string, string>> = {
  studio_author_required: 'Your current session needs administrator access.',
  studio_not_enabled: 'Your organization has not been enabled for Studio.',
  studio_not_configured: 'Ask your application administrator to connect Eachform Studio.',
  not_found: 'That is unavailable in your organization.',
  bad_request: 'Studio could not send that request. Reload Studio and try again.',
  [CONTEXT_CHANGED]: 'Your organization changed in another tab. Reload Studio to continue.',
};

/** The relay binding of this page (the organization and user it was rendered for). */
export interface StudioInstance {
  /** The host's same-origin Studio route, e.g. `/api/eachform/studio`. */
  readonly endpoint: string;
  readonly header: string;
  readonly value: string;
}

export class StudioRequestError extends Error {
  readonly code: string;
  readonly details: unknown;

  constructor(code: string, message?: string, details?: unknown) {
    super(message ?? MESSAGES[code] ?? 'Studio could not complete the request. Try again.');
    this.code = code;
    this.details = details;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * One relay request. A refusal (409 with a code and message from the control plane) becomes a
 * `StudioRequestError` carrying that message, which is product language meant for the admin.
 */
export async function studioRequest<T>(
  instance: StudioInstance,
  path: string,
  method: 'GET' | 'POST',
  read: (value: unknown) => T | undefined,
  options: {
    readonly signal?: AbortSignal;
    readonly body?: Readonly<Record<string, string | number>>;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    [EACHFORM_REQUEST_HEADER]: '1',
    [instance.header]: instance.value,
  };
  if (options.body) headers['content-type'] = 'application/json';
  const response = await fetch(`${instance.endpoint}/${path}`, {
    method,
    credentials: 'same-origin',
    headers,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  const body: unknown = await response.json().catch(() => undefined);
  const result = response.ok ? read(body) : undefined;
  if (result === undefined) {
    const code = isRecord(body) && typeof body['code'] === 'string' ? body['code'] : '';
    const message =
      response.status === 409 && isRecord(body) && typeof body['message'] === 'string'
        ? body['message']
        : undefined;
    throw new StudioRequestError(code, message, isRecord(body) ? body['details'] : undefined);
  }
  return result;
}

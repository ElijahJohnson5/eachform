// Problem answers of the submit route: titles, details and the 409 and 422 errors.

import type { FieldError } from '@eachform/protocol';

import { ROUTE_STATUS, RouteError } from './browser-route.ts';
import type { RouteErrorCode } from './browser-route.ts';
import { problemResponse } from './errors.ts';

const TITLES: Readonly<Record<RouteErrorCode, string>> = {
  method_not_allowed: 'Method not allowed',
  forbidden: 'Forbidden',
  unsupported_media_type: 'Unsupported media type',
  payload_too_large: 'Payload too large',
  bad_request: 'Bad request',
  unknown_slot: 'Not found',
  not_found: 'Not found',
  unauthenticated: 'Not signed in',
  invalid_values: 'Invalid values',
  version_conflict: 'Changed by someone else',
  record_limit: 'Limit reached',
  transition_not_allowed: 'Not allowed in this state',
  idempotency_conflict: 'Request key reused',
  sequence_in_progress: 'In progress',
  busy: 'Busy',
  unavailable: 'Unavailable',
  internal: 'Internal error',
};

const DETAILS: Readonly<Record<RouteErrorCode, string>> = {
  method_not_allowed: 'Use POST.',
  forbidden: 'This request is not allowed.',
  unsupported_media_type: 'Send application/json.',
  payload_too_large: 'The request is too large.',
  bad_request: 'The request is malformed.',
  unknown_slot: 'This form or button does not exist.',
  not_found: 'This form or button does not exist.',
  unauthenticated: 'Sign in and try again.',
  invalid_values: 'Some values are not valid.',
  version_conflict: 'This record was changed after you opened it. Review the current values.',
  record_limit: 'No more records can be saved here.',
  transition_not_allowed: 'This record is no longer in a state that allows this. Reload it.',
  idempotency_conflict: 'This request key was already used for a different request.',
  sequence_in_progress: 'The same request is still being processed. Try again shortly.',
  busy: 'Too many changes at once. Try again.',
  unavailable: 'This cannot be done right now. Try again later.',
  internal: 'Something went wrong.',
};

/** Thrown with the extra problem members of a 409 (current record, refreshed panel). */
export class Conflict extends RouteError {
  readonly extra: Readonly<Record<string, unknown>>;

  constructor(log: string, extra: Readonly<Record<string, unknown>>) {
    super('version_conflict', log);
    this.extra = extra;
  }
}

/**
 * A refusal that carries extra problem members, such as the refreshed panel of a refused board
 * move (ADR-0038), so the browser shows the record where it really is.
 */
export class Refused extends RouteError {
  readonly extra: Readonly<Record<string, unknown>>;

  constructor(code: RouteErrorCode, log: string, extra: Readonly<Record<string, unknown>>) {
    super(code, log);
    this.extra = extra;
  }
}

/** Thrown with the field errors of a 422 (protocol `submit-problem` `errors`). */
export class InvalidValues extends RouteError {
  readonly errors: readonly FieldError[];

  constructor(log: string, errors: readonly FieldError[]) {
    super('invalid_values', log);
    this.errors = errors;
  }
}

export function problem(
  code: RouteErrorCode,
  traceId: string,
  diagnosticId: string | undefined,
  extra: Readonly<Record<string, unknown>> = {},
  said?: string,
): Response {
  return problemResponse(
    {
      type: 'about:blank',
      title: TITLES[code],
      status: ROUTE_STATUS[code],
      // A refusal the host explained (denied()) says why in its words.
      detail: code === 'forbidden' && said !== undefined ? said : DETAILS[code],
      code,
      traceId,
      ...(diagnosticId === undefined ? {} : { diagnosticId }),
    },
    extra,
    code === 'method_not_allowed' ? { allow: 'POST' } : {},
  );
}

/**
 * Errors the CLI reports to the user. Messages never contain tokens. Every error carries a stable
 * `EF` code and one line that says what to do (`codes.ts`), printed as:
 *
 * ```text
 * error[EF0303]: HTTP 404. Not Found
 *   fix: Check the app, environment, feature, tenant or id (and that it is in your organization).
 *   trace id: 0af7651916cd43dd8448eb211c80319c
 * ```
 */

import { codeForStatus, fixFor } from './codes.ts';
import type { Code } from './codes.ts';

export interface CliErrorOptions {
  readonly exitCode?: number;
  readonly traceId?: string;
  /** Default `EF0001` (`EF0002` for usage errors). */
  readonly code?: Code;
  /** The one line that says what to do; default: the code's own. */
  readonly fix?: string;
}

/** A failure with a message for the user and a process exit code. */
export class CliError extends Error {
  readonly exitCode: number;
  /** The `x-trace-id` of the request this concerns, printed on its own line. */
  readonly traceId: string | undefined;
  readonly code: Code;
  readonly fix: string;

  constructor(message: string, options: CliErrorOptions = {}) {
    super(message);
    this.name = 'CliError';
    this.exitCode = options.exitCode ?? 1;
    this.traceId = options.traceId;
    this.code = options.code ?? 'EF0001';
    this.fix = options.fix ?? fixFor(this.code);
  }
}

/** Bad command line: unknown command or flag, missing argument, malformed value. Exit code 2. */
export class UsageError extends CliError {
  constructor(message: string, options: { code?: Code; fix?: string } = {}) {
    super(message, { exitCode: 2, code: options.code ?? 'EF0002', ...options });
    this.name = 'UsageError';
  }
}

/** What the user can do about each management API status. */
const HINTS: Readonly<Record<number, string>> = {
  401: 'The token was rejected (missing, expired or revoked). Log in again with a fresh token: eachform login --api-url <url> --token-stdin',
  403: 'The token may not do this: it lacks the scope, it is not a CLI token, or your role does not allow it (engineers push contracts, drafts and builds; publishers activate contracts, approve releases and change installations).',
  404: 'Not found, or not in your organization. Check the app, environment, feature, tenant, revision or id.',
  409: 'The request conflicts with the current state.',
  413: 'The request is too large for the server.',
  422: 'The server refused the input.',
  503: 'The control plane cannot do this right now (approvals and snapshot publication need its signing keys). Try again later or ask the operator.',
};

/** A management API answer other than the expected one. */
export class ApiError extends CliError {
  readonly status: number;
  declare readonly traceId: string;
  readonly serverMessage: string | undefined;
  /** The refusal code of the answer (`evidence_missing`, `stale_revision`, …), when it has one. */
  readonly serverCode: string | undefined;

  constructor(
    status: number,
    serverMessage: string | undefined,
    traceId: string,
    serverCode?: string,
  ) {
    const hint = HINTS[status] ?? 'Unexpected answer from the management API.';
    const server = serverMessage ? ` ${serverMessage}` : '';
    super(`HTTP ${status}.${server} ${hint}`.replaceAll(/\s+/g, ' ').trim(), {
      traceId,
      code: codeForStatus(status),
    });
    this.name = 'ApiError';
    this.status = status;
    this.serverMessage = serverMessage;
    this.serverCode = serverCode;
  }
}

/** The connection or the answer failed (no usable HTTP status). */
export class TransportError extends CliError {
  declare readonly traceId: string;

  constructor(message: string, traceId: string) {
    super(message, { traceId, code: 'EF0310' });
    this.name = 'TransportError';
  }
}

// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;

/**
 * Text from the server or from build output, safe to print: control characters (including the
 * ESC of terminal escape sequences) become `?`, and it is cut to `max` characters.
 */
export function printable(text: string, max = 500): string {
  const cleaned = text.replaceAll(CONTROL, '?');
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

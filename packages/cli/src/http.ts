/**
 * The management API client (`/api/v1`). Every request carries the bearer token and a fresh
 * `x-trace-id` (printed with every error, recorded in the control plane's audit log). `https:`
 * is TLS 1.3 only with post-quantum key exchange (X25519MLKEM768), the settings of
 * `@eachform/server/tls` (ADR-0010). Plain `http:` is accepted only for a loopback host, unless
 * the user passes `--allow-plain-http`, because the token would travel in clear text. Redirects
 * are never followed (a redirect must not carry the token elsewhere), and response bodies are
 * read up to a bound.
 */

import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { Agent, request as httpsRequest } from 'node:https';
import type { AgentOptions } from 'node:https';
import { isIP } from 'node:net';

import { secureTlsOptions } from '@eachform/server/tls';

import { ApiError, CliError, TransportError, printable } from './errors.ts';

/** Largest response body read (an approved envelope is about 22 KB, a build report < 1 MB). */
export const MAX_RESPONSE_BYTES: number = 8 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 30_000;

export interface ClientOptions {
  readonly apiUrl: string;
  readonly token: string;
  /** Allow `http:` to a host that is not loopback (the token travels unencrypted). */
  readonly allowPlainHttp?: boolean;
  /** PEM CA certificates to trust for `https:` instead of Node's public roots. */
  readonly ca?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface ApiResponse {
  readonly status: number;
  /** The parsed JSON body, or `undefined` for an empty body (204). */
  readonly body: unknown;
  readonly traceId: string;
}

function isLoopback(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  return isIP(hostname) === 4 && hostname.startsWith('127.');
}

/**
 * Validates the API base URL: `http(s)://host[:port][/prefix]`, no credentials, query or
 * fragment; plain `http:` only for loopback unless allowed. Returns it without a trailing slash.
 *
 * @throws {CliError}
 */
export function parseApiUrl(text: string, allowPlainHttp = false): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new CliError(`the API URL is not a valid URL: ${printable(text, 200)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CliError('the API URL must use https (or http on loopback)');
  }
  if (url.username || url.password) throw new CliError('the API URL must not contain credentials');
  if (url.search || url.hash) throw new CliError('the API URL must not have a query or fragment');
  if (url.protocol === 'http:' && !isLoopback(url.hostname) && !allowPlainHttp) {
    throw new CliError(
      `refusing plain http to ${url.host}: the token would travel unencrypted. Use https, a loopback address, or --allow-plain-http for a network you trust`,
    );
  }
  url.pathname = url.pathname.replace(/\/+$/u, '');
  return url;
}

export function newTraceId(): string {
  return randomBytes(16).toString('hex');
}

async function readBody(incoming: IncomingMessage, max: number): Promise<Buffer | undefined> {
  const declared = Number(incoming.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) {
    incoming.destroy();
    return undefined;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of incoming) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buffer.length;
    if (total > max) {
      incoming.destroy();
      return undefined;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** The server's `{ "message": … }`, cleaned for printing. */
/** A refusal names what to do next (ADR-0026), so its message is kept whole up to this length. */
const MAX_SERVER_MESSAGE = 1200;

/** The `message` and `code` of an error body, when it has them. */
function serverError(body: Buffer): { message: string | undefined; code: string | undefined } {
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    const field = (name: string): unknown =>
      typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, name) : undefined;
    const message = field('message');
    const code = field('code');
    return {
      message:
        typeof message === 'string' && message.length > 0
          ? printable(message, MAX_SERVER_MESSAGE)
          : undefined,
      code: typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(code) ? code : undefined,
    };
  } catch {
    return { message: undefined, code: undefined };
  }
}

/** A client for one API URL and token. */
export class ManagementClient {
  readonly #base: URL;
  readonly #token: string;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #agent: Agent | undefined;

  constructor(options: ClientOptions) {
    this.#base = parseApiUrl(options.apiUrl, options.allowPlainHttp ?? false);
    this.#token = options.token;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    this.#agent =
      this.#base.protocol === 'https:'
        ? new Agent({
            keepAlive: false,
            ...secureTlsOptions(options.ca === undefined ? {} : { ca: options.ca }),
          })
        : undefined;
  }

  /** The base URL (origin and optional path prefix), for messages. */
  get baseUrl(): string {
    return this.#base.href.replace(/\/$/u, '');
  }

  /** TLS settings of the https agent (tests check the policy). */
  get tlsOptions(): AgentOptions | undefined {
    return this.#agent?.options;
  }

  /**
   * Sends one request to `/api/v1{path}` and returns the answer when its status is in `expect`.
   *
   * @throws {ApiError} for any other status, {TransportError} for connection, timeout, size or
   *   JSON failures
   */
  async request(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    options: {
      readonly body?: Uint8Array;
      readonly expect: readonly number[];
      /** Extra request headers (`if-match`); they cannot replace the ones set here. */
      readonly headers?: Readonly<Record<string, string>>;
    },
  ): Promise<ApiResponse> {
    const traceId = newTraceId();
    // The base may carry a path prefix (a reverse proxy); never a "//" (protocol-relative).
    const prefix = this.#base.pathname.replace(/\/+$/u, '');
    const url = new URL(`${this.#base.origin}${prefix}/api/v1${path}`);
    const headers: Record<string, string> = {
      ...options.headers,
      accept: 'application/json',
      authorization: `Bearer ${this.#token}`,
      'user-agent': 'eachform-cli/0.0.0',
      'x-trace-id': traceId,
    };
    if (options.body) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(options.body.length);
    }
    const signal = AbortSignal.timeout(this.#timeoutMs);
    let incoming: IncomingMessage;
    try {
      incoming = await new Promise<IncomingMessage>((resolve, reject) => {
        const settings = { method, headers, signal };
        const outgoing =
          url.protocol === 'https:'
            ? httpsRequest(url, { ...settings, agent: this.#agent }, resolve)
            : httpRequest(url, settings, resolve);
        outgoing.on('error', reject);
        outgoing.end(options.body ? Buffer.from(options.body) : undefined);
      });
    } catch (error) {
      throw new TransportError(this.#transportMessage(error, signal), traceId);
    }
    let body: Buffer | undefined;
    try {
      body = await readBody(incoming, this.#maxResponseBytes);
    } catch (error) {
      throw new TransportError(this.#transportMessage(error, signal), traceId);
    }
    const status = incoming.statusCode ?? 0;
    if (body === undefined) {
      throw new TransportError(
        `the response (HTTP ${status}) is larger than ${this.#maxResponseBytes} bytes`,
        traceId,
      );
    }
    if (status >= 300 && status < 400) {
      throw new TransportError(
        `the server redirected (HTTP ${status}); redirects are not followed. Check the API URL`,
        traceId,
      );
    }
    if (!options.expect.includes(status)) {
      const error = serverError(body);
      throw new ApiError(status, error.message, traceId, error.code);
    }
    if (body.length === 0) return { status, body: undefined, traceId };
    try {
      return { status, body: JSON.parse(body.toString('utf8')), traceId };
    } catch {
      throw new TransportError(`the server's answer (HTTP ${status}) is not JSON`, traceId);
    }
  }

  #transportMessage(error: unknown, signal: AbortSignal): string {
    if (signal.aborted) return `no answer from ${this.baseUrl} within ${this.#timeoutMs} ms`;
    const cause = error instanceof Error ? error : undefined;
    const code = cause && 'code' in cause ? String(cause.code) : undefined;
    return `cannot reach ${this.baseUrl}: ${printable(code ?? cause?.message ?? 'connection failed', 200)}`;
  }
}

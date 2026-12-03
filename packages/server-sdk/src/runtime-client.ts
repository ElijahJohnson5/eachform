/**
 * Minimal signed HTTP client for the runtime's private API (draft §1). It never throws for
 * transport problems: every failure comes back as a typed {@link RuntimeCallFailure} so callers
 * can map it to a fail-closed result.
 */

import { Agent } from 'node:https';

import { httpsRequest } from './https-request.ts';
import { decodeSecret, isKeyId, signedHeaders } from './signing.ts';
import { declaresMoreThan, readLimited } from './streams.ts';
import { secureTlsOptions } from './tls.ts';
import type { SecureTlsInput } from './tls.ts';

/** Runtime connection settings. */
export interface RuntimeConfig {
  /** Base URL of the runtime, origin only, e.g. `http://127.0.0.1:7400`. Never sent to browsers. */
  readonly url: string;
  /** Key identifier, `^[a-z0-9-]{1,32}$`. */
  readonly keyId: string;
  /** Shared secret: hex string (as in `ADAPTIVE_RUNTIME_KEYS`) or raw bytes, at least 32 bytes. */
  readonly secret: string | Uint8Array;
  /**
   * For an `https:` URL (TLS as defense in depth on top of the request and response MACs): the CA
   * to trust and the key exchange groups. `https:` always means TLS 1.3 with post-quantum key
   * exchange (ADR-0010); a runtime that offers less is unreachable.
   */
  readonly tls?: SecureTlsInput;
}

/** Why a runtime call produced no usable response body. */
export type RuntimeCallFailureKind =
  /** Deadline elapsed before a complete response arrived. */
  | 'timeout'
  /** The caller's AbortSignal fired. */
  | 'cancelled'
  /** Connection refused/reset, DNS failure, TLS failure, ... */
  | 'unreachable'
  /** A status other than 200 (including 401 for authentication failures). */
  | 'http_status'
  /** The response body exceeded the size limit. */
  | 'response_too_large';

export interface RuntimeCallFailure {
  readonly ok: false;
  readonly kind: RuntimeCallFailureKind;
  /** Short diagnostic for server logs only (never for browsers). */
  readonly detail: string;
  readonly status?: number;
}

export interface RuntimeCallSuccess {
  readonly ok: true;
  readonly body: Uint8Array;
}

export type RuntimeCallResult = RuntimeCallSuccess | RuntimeCallFailure;

/** A validated runtime config with the decoded secret. Keep it in private state. */
export interface ResolvedRuntime {
  readonly origin: string;
  readonly keyId: string;
  readonly secret: Uint8Array;
  /** Set for `https:` origins: enforces TLS 1.3 and post-quantum key exchange. */
  readonly httpsAgent?: Agent;
}

/**
 * Validates runtime settings.
 *
 * @throws {TypeError} with a message that never contains the secret
 */
export function resolveRuntimeConfig(config: RuntimeConfig): ResolvedRuntime {
  let url: URL;
  try {
    url = new URL(config.url);
  } catch {
    throw new TypeError('runtime.url is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError('runtime.url must use http or https');
  }
  if (url.username || url.password) throw new TypeError('runtime.url must not contain credentials');
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new TypeError('runtime.url must be an origin without path, query or fragment');
  }
  if (!isKeyId(config.keyId)) {
    throw new TypeError('runtime.keyId must match ^[a-z0-9-]{1,32}$');
  }
  if (config.tls && url.protocol !== 'https:') {
    throw new TypeError('runtime.tls needs an https runtime.url');
  }
  const resolved = { origin: url.origin, keyId: config.keyId, secret: decodeSecret(config.secret) };
  if (url.protocol === 'http:') return resolved;
  return {
    ...resolved,
    httpsAgent: new Agent({ keepAlive: true, ...secureTlsOptions(config.tls) }),
  };
}

/** Options for one runtime call. */
export interface CallOptions {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly body?: Uint8Array;
  /** Sign the request (everything except `GET /v1/health`). */
  readonly signed: boolean;
  /** Absolute deadline in `Date.now()` milliseconds; the whole call, including the body read. */
  readonly deadline: number;
  readonly maxResponseBytes: number;
  readonly signal?: AbortSignal | undefined;
}

/**
 * Performs one request against the runtime. Resolves with the body of a 200 response, or with a
 * typed failure. Redirects are not followed. Never rejects.
 */
export async function callRuntime(
  runtime: ResolvedRuntime,
  options: CallOptions,
): Promise<RuntimeCallResult> {
  const remaining = options.deadline - Date.now();
  if (remaining <= 0)
    return { ok: false, kind: 'timeout', detail: 'deadline elapsed before sending' };
  if (options.signal?.aborted) return { ok: false, kind: 'cancelled', detail: 'aborted by caller' };

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, remaining);
  const onAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const body = options.body ?? new Uint8Array(0);
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.body) headers['content-type'] = 'application/json';
  if (options.signed) {
    Object.assign(
      headers,
      signedHeaders(runtime.keyId, runtime.secret, options.method, options.path, body),
    );
  }

  const failure = (error: unknown): RuntimeCallFailure => {
    if (timedOut) return { ok: false, kind: 'timeout', detail: 'deadline elapsed' };
    if (options.signal?.aborted)
      return { ok: false, kind: 'cancelled', detail: 'aborted by caller' };
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    const code =
      typeof cause === 'object' && cause !== null && 'code' in cause
        ? String(cause.code)
        : undefined;
    const name = cause instanceof Error ? cause.name : typeof cause;
    return { ok: false, kind: 'unreachable', detail: code ?? name };
  };

  try {
    const url = `${runtime.origin}${options.path}`;
    const response = runtime.httpsAgent
      ? await httpsRequest(
          url,
          {
            method: options.method,
            headers,
            ...(options.body ? { body: options.body } : {}),
            signal: controller.signal,
          },
          runtime.httpsAgent,
        )
      : await fetch(url, {
          method: options.method,
          headers,
          ...(options.body ? { body: options.body } : {}),
          redirect: 'manual',
          signal: controller.signal,
          cache: 'no-store',
        });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        kind: 'http_status',
        status: response.status,
        detail: `HTTP ${response.status}`,
      };
    }
    const read = declaresMoreThan(response.headers.get('content-length'), options.maxResponseBytes)
      ? undefined
      : await readLimited(response.body, options.maxResponseBytes);
    if (!read) await response.body?.cancel().catch(() => undefined);
    if (!read) {
      return {
        ok: false,
        kind: 'response_too_large',
        detail: `response over ${options.maxResponseBytes} bytes`,
      };
    }
    return { ok: true, body: read };
  } catch (error) {
    return failure(error);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

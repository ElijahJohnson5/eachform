/**
 * Minimal signed HTTP client for the runtime's private API (draft §1). It never throws for
 * transport problems: every failure comes back as a typed {@link RuntimeCallFailure} so callers
 * can map it to a fail-closed result.
 *
 * Signed calls are authenticated in both directions (`protocol/README.md`, "Signed responses"):
 * a 200 is returned only if its `x-eachform-response-signature` verifies, in constant time, over
 * the status and the exact body bytes received, bound to this request's key id, nonce,
 * timestamp, path and body hash. Nothing is parsed before that check.
 */

import { Agent } from 'node:https';
import { isIP } from 'node:net';

import {
  SIGNED_RESPONSE_HEADERS,
  bodySha256Hex,
  deriveResponseKey,
  responseSigningString,
  verifyResponse,
} from '@eachform/protocol/signing';

import { ATTESTATION_HEADER, deriveAttestationKey } from './attestation.ts';
import { deadlineClock } from './clock.ts';
import { httpsRequest } from './https-request.ts';
import { decodeSecret, generateNonce, isKeyId, signedHeaders } from './signing.ts';
import { declaresMoreThan, readLimited } from './streams.ts';
import { secureTlsOptions } from './tls.ts';
import type { SecureTlsInput } from './tls.ts';

/** Runtime connection settings. */
export interface RuntimeConfig {
  /**
   * Base URL of the runtime, origin only, e.g. `http://127.0.0.1:7171`. Never sent to browsers.
   * Plain `http:` is accepted only for a loopback host (`127.0.0.0/8`, `::1`, `localhost`)
   * unless {@link allowInsecureRemote} is set.
   */
  readonly url: string;
  /** Key identifier, `^[a-z0-9-]{1,32}$`. */
  readonly keyId: string;
  /** Shared secret: hex string (as in `EACHFORM_RUNTIME_KEYS`) or raw bytes, at least 32 bytes. */
  readonly secret: string | Uint8Array;
  /**
   * Allow plain `http:` to a host that is not loopback, e.g. `http://runtime:7171` on a private
   * compose network. Requests and responses stay authenticated (HMAC both ways), but guard
   * inputs, tenant and actor ids travel unencrypted, so only set this for a private network you
   * trust for confidentiality. Default `false`: such a URL is refused at construction.
   */
  readonly allowInsecureRemote?: boolean;
  /**
   * For an `https:` URL (TLS as defense in depth on top of the request and response MACs): the CA
   * to trust and the key exchange groups. `https:` always means TLS 1.3 with post-quantum key
   * exchange (ADR-0010); a runtime that offers less is unreachable.
   */
  readonly tls?: SecureTlsInput;
  /**
   * Open a keep-alive connection to the runtime at construction (one unsigned `GET /v1/health`
   * whose answer is ignored), so a fresh process's first guard does not pay for loading the HTTP
   * client and connecting inside its 100 ms budget. Never blocks construction and never throws.
   * Default `true`.
   */
  readonly warmUp?: boolean;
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
  | 'response_too_large'
  /** A 200 to a signed request whose response MAC is missing or does not verify. */
  | 'unauthenticated_response';

export interface RuntimeCallFailure {
  readonly ok: false;
  readonly kind: RuntimeCallFailureKind;
  /** Short diagnostic for server logs only (never for browsers). */
  readonly detail: string;
  readonly status?: number;
  /**
   * For `http_status`: the runtime's `{"error": code}` when the response MAC verified (so the
   * code is the runtime's own), else absent.
   */
  readonly runtimeError?: string;
}

export interface RuntimeCallSuccess {
  readonly ok: true;
  /** The exact body bytes received (authenticated for signed calls). */
  readonly body: Uint8Array;
  /** Signed calls: the runtime's self-MACed attestation header, if any (ADR-0021). */
  readonly attestation?: string;
}

export type RuntimeCallResult = RuntimeCallSuccess | RuntimeCallFailure;

/** A validated runtime config with the decoded secret. Keep it in private state. */
export interface ResolvedRuntime {
  readonly origin: string;
  readonly keyId: string;
  readonly secret: Uint8Array;
  /** HKDF-derived key that authenticates the runtime's responses. */
  readonly responseKey: Uint8Array;
  /** HKDF-derived key that verifies the runtime's attestations (ADR-0021). */
  readonly attestationKey: Uint8Array;
  /** Set for `https:` origins: enforces TLS 1.3 and post-quantum key exchange. */
  readonly httpsAgent?: Agent;
  /** Warm the connection at construction ({@link RuntimeConfig.warmUp}). */
  readonly warmUp: boolean;
}

/** Whether `hostname` (as `URL.hostname` spells it) is a loopback host. */
function isLoopback(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  // URL normalizes IPv4 (`127.1`, `0x7f.1`, ... become dotted decimal).
  return isIP(hostname) === 4 && hostname.startsWith('127.');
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
  if (config.allowInsecureRemote !== undefined && typeof config.allowInsecureRemote !== 'boolean') {
    throw new TypeError('runtime.allowInsecureRemote must be a boolean');
  }
  if (url.protocol === 'http:' && !isLoopback(url.hostname) && !config.allowInsecureRemote) {
    throw new TypeError(
      'runtime.url uses plain http to a host that is not loopback; guard inputs would travel ' +
        'unencrypted. Use a loopback address, or set runtime.allowInsecureRemote: true for a ' +
        'private network you trust',
    );
  }
  if (!isKeyId(config.keyId)) {
    throw new TypeError('runtime.keyId must match ^[a-z0-9-]{1,32}$');
  }
  if (config.warmUp !== undefined && typeof config.warmUp !== 'boolean') {
    throw new TypeError('runtime.warmUp must be a boolean');
  }
  if (config.tls && url.protocol !== 'https:') {
    throw new TypeError('runtime.tls needs an https runtime.url');
  }
  const secret = decodeSecret(config.secret);
  const resolved = {
    origin: url.origin,
    keyId: config.keyId,
    secret,
    responseKey: deriveResponseKey(secret),
    attestationKey: deriveAttestationKey(secret),
    warmUp: config.warmUp ?? true,
  };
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
  /**
   * Sign the request and require an authenticated response (everything except
   * `GET /v1/health`).
   */
  readonly signed: boolean;
  /**
   * Absolute deadline in {@link deadlineClock} milliseconds (`Date.now()` in production); the
   * whole call, including the body read.
   */
  readonly deadline: number;
  readonly maxResponseBytes: number;
  readonly signal?: AbortSignal | undefined;
}

/** What a signed request committed to; the response MAC must name the same values. */
interface SentRequest {
  readonly method: string;
  readonly path: string;
  readonly timestamp: number;
  readonly nonce: string;
  readonly bodySha256: string;
}

/** Largest error body read to check its MAC for diagnostics (runtime error bodies are tiny). */
const MAX_ERROR_BODY_BYTES = 1024;

/**
 * Checks the response MAC of `body` (the exact bytes received) for `sent`. Returns `undefined`
 * when it verifies, otherwise why not (for logs).
 */
function responseMacProblem(
  runtime: ResolvedRuntime,
  sent: SentRequest,
  status: number,
  headers: Headers,
  body: Uint8Array,
): string | undefined {
  const signature = headers.get(SIGNED_RESPONSE_HEADERS.signature);
  if (signature === null) return 'response signature missing';
  // A repeated header arrives joined with ", " and so never equals the key id.
  if (headers.get(SIGNED_RESPONSE_HEADERS.keyId) !== runtime.keyId) {
    return 'response key id missing or not the request key id';
  }
  const input = responseSigningString({
    keyId: runtime.keyId,
    status,
    method: sent.method,
    path: sent.path,
    timestamp: sent.timestamp,
    nonce: sent.nonce,
    requestBodySha256: sent.bodySha256,
    responseBodySha256: bodySha256Hex(body),
  });
  return verifyResponse(runtime.responseKey, input, signature)
    ? undefined
    : 'response signature invalid';
}

/** The runtime's `{"error": code}` from an authenticated error body, if it has one. */
function errorCode(body: Uint8Array): string | undefined {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    if (typeof parsed !== 'object' || parsed === null || !('error' in parsed)) return undefined;
    const code = parsed.error;
    return typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Performs one request against the runtime. Resolves with the body of a 200 response (for a
 * signed call, only once its response MAC verified), or with a typed failure. Redirects are not
 * followed. Never rejects.
 */
export async function callRuntime(
  runtime: ResolvedRuntime,
  options: CallOptions,
): Promise<RuntimeCallResult> {
  const clock = deadlineClock();
  const remaining = options.deadline - clock.now();
  if (remaining <= 0)
    return { ok: false, kind: 'timeout', detail: 'deadline elapsed before sending' };
  if (options.signal?.aborted) return { ok: false, kind: 'cancelled', detail: 'aborted by caller' };

  const controller = new AbortController();
  let timedOut = false;
  const cancelTimer = clock.after(remaining, () => {
    timedOut = true;
    controller.abort();
  });
  const onAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const body = options.body ?? new Uint8Array(0);
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.body) headers['content-type'] = 'application/json';
  let sent: SentRequest | undefined;
  if (options.signed) {
    sent = {
      method: options.method,
      path: options.path,
      timestamp: Math.floor(Date.now()),
      nonce: generateNonce(),
      bodySha256: bodySha256Hex(body),
    };
    Object.assign(
      headers,
      signedHeaders(
        runtime.keyId,
        runtime.secret,
        options.method,
        options.path,
        body,
        sent.timestamp,
        sent.nonce,
      ),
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
      // Fails closed whatever it says. A valid MAC only makes the runtime's error code
      // trustworthy for the log line.
      let detail = `HTTP ${response.status}`;
      let runtimeError: string | undefined;
      const small = !declaresMoreThan(response.headers.get('content-length'), MAX_ERROR_BODY_BYTES);
      const errorBody =
        sent && small ? await readLimited(response.body, MAX_ERROR_BODY_BYTES) : undefined;
      if (!errorBody) await response.body?.cancel().catch(() => undefined);
      if (sent && errorBody) {
        const problem = responseMacProblem(
          runtime,
          sent,
          response.status,
          response.headers,
          errorBody,
        );
        const code = problem === undefined ? errorCode(errorBody) : undefined;
        runtimeError = code;
        detail +=
          problem === undefined
            ? ` (authenticated${code ? `: ${code}` : ''})`
            : ' (not authenticated)';
      }
      return {
        ok: false,
        kind: 'http_status',
        status: response.status,
        detail,
        ...(runtimeError === undefined ? {} : { runtimeError }),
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
    if (sent) {
      const problem = responseMacProblem(runtime, sent, 200, response.headers, read);
      if (problem !== undefined) {
        return { ok: false, kind: 'unauthenticated_response', status: 200, detail: problem };
      }
    }
    const attestation = sent ? response.headers.get(ATTESTATION_HEADER) : null;
    return { ok: true, body: read, ...(attestation === null ? {} : { attestation }) };
  } catch (error) {
    return failure(error);
  } finally {
    cancelTimer();
    options.signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Waits for a warm-up that is still running (bounded by its own timeout), or until `signal`
 * fires. One-time client initialisation, not evaluation: callers wait before their deadline clock
 * starts, at most once per process, and at most {@link WARM_UP_TIMEOUT_MS}. Never rejects.
 */
export async function awaitWarmUp(
  pending: Promise<unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (pending === undefined || signal?.aborted) return;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([pending, aborted]);
  } catch {
    // A warm-up never rejects; if it did, the caller still evaluates (and fails closed itself).
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

/** Upper bound for the warm-up probe; a guard waits for a pending warm-up at most this long. */
export const WARM_UP_TIMEOUT_MS = 1000;

/** How the warm-up probe ended (for a startup log line). */
export interface WarmUpResult {
  /** Something answered with HTTP (any status): the client is loaded and a connection is open. */
  readonly connected: boolean;
  readonly latencyMs: number;
  readonly detail: string;
}

/**
 * Loads the HTTP client and opens a keep-alive connection to the runtime: one unsigned
 * `GET /v1/health` whose answer is ignored (it is not authenticated and decides nothing). The
 * request starts synchronously, so the client module loads in the caller's tick (at construction,
 * outside any guard deadline). Never rejects.
 */
export async function warmUpConnection(runtime: ResolvedRuntime): Promise<WarmUpResult> {
  const clock = deadlineClock();
  const started = clock.now();
  const result = await callRuntime(runtime, {
    method: 'GET',
    path: '/v1/health',
    signed: false,
    deadline: started + WARM_UP_TIMEOUT_MS,
    maxResponseBytes: 4096,
  });
  const latencyMs = clock.now() - started;
  if (result.ok) return { connected: true, latencyMs, detail: 'HTTP 200' };
  // Any HTTP answer means the client is loaded and a connection is open.
  const connected = result.kind === 'http_status' || result.kind === 'response_too_large';
  return { connected, latencyMs, detail: `${result.kind}: ${result.detail}` };
}

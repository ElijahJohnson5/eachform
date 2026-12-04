/**
 * Low-level test helpers for this package's own tests: a fake runtime on a local `node:http`
 * server whose every answer a test scripts (status, raw body, delay, dropped connection, a
 * missing or wrong MAC). It verifies signatures and MACs its answers with the same code as the
 * public fake runtime (`fake-runtime.ts`, exported as `@eachform/server/testing`), which hosts
 * use instead. Not exported from the package.
 *
 * The SDK warms its connection at construction with an unsigned `GET /v1/health`; this fake
 * answers those probes itself (unrecorded, `404`) unless `health: 'handler'` is set, so a test's
 * handler and `requests` only see the calls under test.
 */

import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import {
  responseMacHeaders as macHeaders,
  verifySignature as verifiedKey,
} from './fake-runtime.ts';
import type { EachformLogger, LogFields } from './logger.ts';

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

export interface FakeResponse {
  readonly status?: number;
  /** Object bodies are JSON-encoded; strings and bytes are sent as they are. */
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  /** Wait before responding. */
  readonly delayMs?: number;
  /** Destroy the socket instead of responding. */
  readonly destroy?: boolean;
  /**
   * MAC the response when the request verified under a key the fake holds. Default `true`;
   * `false` answers like the genuine runtime minus the MAC. `headers` are applied after the MAC
   * headers, so a test can also replace them.
   */
  readonly sign?: boolean;
}

export type FakeHandler = (request: RecordedRequest) => FakeResponse | Promise<FakeResponse>;

export interface FakeRuntime {
  readonly url: string;
  readonly requests: RecordedRequest[];
  handler: FakeHandler;
  /** Warm-up health probes answered by the fake itself (`health: 'auto'`). */
  readonly healthProbes: number;
  close(): Promise<void>;
}

export interface FakeRuntimeOptions {
  /**
   * Keys the fake holds: it verifies requests with them and MACs its answer to a request that
   * verified, like the runtime. Default: the test key. `{}` is an impostor that knows no key.
   */
  readonly keys?: Readonly<Record<string, Uint8Array>>;
  /**
   * `auto` (default): answer `GET /v1/health` with `404` without recording it or calling the
   * handler (the SDK's construction-time warm-up). `handler`: treat it like any other request.
   */
  readonly health?: 'auto' | 'handler';
}

function bodyBytes(body: unknown): Buffer {
  if (body === undefined) return Buffer.alloc(0);
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body);
  return Buffer.from(JSON.stringify(body), 'utf8');
}

/**
 * The response MAC headers the runtime sends for `status` and `body` in answer to `request`
 * (`protocol/README.md`, "Signed responses"), or none if the request does not verify under one
 * of `keys`.
 */
export function responseMacHeaders(
  request: RecordedRequest,
  keys: Readonly<Record<string, Uint8Array>>,
  status: number,
  body: Uint8Array,
): Record<string, string> {
  const keyId = verifiedKey(request, keys);
  const secret = keyId === undefined ? undefined : keys[keyId];
  if (keyId === undefined || secret === undefined) return {};
  return macHeaders(request, keyId, secret, status, body);
}

function send(
  response: ServerResponse,
  request: RecordedRequest,
  reply: FakeResponse,
  keys: Readonly<Record<string, Uint8Array>>,
): void {
  const bytes = bodyBytes(reply.body);
  const status = reply.status ?? 200;
  const mac = reply.sign === false ? {} : responseMacHeaders(request, keys, status, bytes);
  response.writeHead(status, {
    'content-type': 'application/json',
    ...mac,
    ...reply.headers,
  });
  response.end(bytes);
}

/** Starts a fake runtime on 127.0.0.1 with an ephemeral port. */
export async function startFakeRuntime(
  handler: FakeHandler,
  options: FakeRuntimeOptions = {},
): Promise<FakeRuntime> {
  const keys = options.keys ?? { [TEST_KEY_ID]: TEST_SECRET };
  const requests: RecordedRequest[] = [];
  const sockets = new Set<Socket>();
  const state: { handler: FakeHandler; healthProbes: number } = { handler, healthProbes: 0 };
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const recorded: RecordedRequest = {
        method: request.method ?? '',
        path: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks),
      };
      if (
        options.health !== 'handler' &&
        recorded.method === 'GET' &&
        recorded.path === '/v1/health'
      ) {
        state.healthProbes += 1;
        response.writeHead(404).end();
        return;
      }
      requests.push(recorded);
      void (async () => {
        const reply = await state.handler(recorded);
        if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
        if (reply.destroy) {
          request.socket.destroy();
          return;
        }
        if (!response.destroyed) send(response, recorded, reply, keys);
      })().catch(() => request.socket.destroy());
    });
  });
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    get handler() {
      return state.handler;
    },
    set handler(next: FakeHandler) {
      state.handler = next;
    },
    get healthProbes() {
      return state.healthProbes;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Verifies a recorded request's authentication the way the runtime must (protocol README,
 * "Runtime private API"), using the reference implementation: known key, canonical fresh
 * timestamp, nonce pattern, path exactly as received (a query string is rejected), constant-time
 * signature comparison.
 */
export function verifySignature(
  request: RecordedRequest,
  keys: Readonly<Record<string, Uint8Array>>,
  now: number = Date.now(),
): boolean {
  return verifiedKey(request, keys, now) !== undefined;
}

/** 32-byte test secret (hex) and its bytes. */
export const TEST_SECRET_HEX = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
export const TEST_SECRET: Uint8Array = Uint8Array.from(Buffer.from(TEST_SECRET_HEX, 'hex'));
export const TEST_KEY_ID = 'test-key';

/** Reference-app-shaped guard input schema (raw JSON Schema). */
export const COMPLETION_INPUT_SCHEMA: Readonly<Record<string, unknown>> = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  additionalProperties: false,
  required: ['job', 'evidence'],
  properties: {
    job: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'kind', 'valueCents', 'status'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 128 },
        kind: { enum: ['commercial', 'standard'] },
        valueCents: { type: 'integer', minimum: 0, maximum: 9007199254740991 },
        status: { type: 'string', maxLength: 32 },
      },
    },
    evidence: {
      type: 'object',
      additionalProperties: false,
      required: ['verifiedPhotoRefs', 'checklistComplete'],
      properties: {
        verifiedPhotoRefs: {
          type: 'array',
          maxItems: 100,
          items: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        },
        checklistComplete: { type: 'boolean' },
        note: { type: 'string', maxLength: 100_000 },
      },
    },
  },
};

/** The TypeScript shape of {@link COMPLETION_INPUT_SCHEMA}. */
export interface CompletionInput {
  job: { id: string; kind: 'commercial' | 'standard'; valueCents: number; status: string };
  evidence: {
    verifiedPhotoRefs: { id: string }[];
    checklistComplete: boolean;
    note?: string | undefined;
  };
}

/** The first recorded request; throws if there is none. */
export function firstRequest(runtime: FakeRuntime): RecordedRequest {
  const [request] = runtime.requests;
  if (!request) throw new Error('the fake runtime received no request');
  return request;
}

/** A valid input for {@link COMPLETION_INPUT_SCHEMA}. */
export function completionInput(): CompletionInput {
  return {
    job: { id: 'job_1', kind: 'commercial', valueCents: 500_001, status: 'in_progress' },
    evidence: { verifiedPhotoRefs: [{ id: 'ph_1' }], checklistComplete: false },
  };
}

/** Trusted context for tenant A. */
export const TENANT_A: { tenantId: string; actor: { id: string; roles: string[] } } = {
  tenantId: 'tenant-a',
  actor: { id: 'user_1', roles: ['technician'] },
};

export interface CapturedEvent {
  readonly level: string;
  readonly event: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface CapturingLogger {
  readonly events: CapturedEvent[];
  readonly logger: Required<EachformLogger>;
  /** Everything logged, as one JSON string, for leak assertions. */
  text(): string;
}

/** A logger that records every event. */
export function captureLogger(): CapturingLogger {
  const events: CapturedEvent[] = [];
  const record =
    (level: string) =>
    (event: string, fields: LogFields): void => {
      events.push({ level, event, fields: { ...fields } });
    };
  return {
    events,
    logger: {
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    },
    text: () => JSON.stringify(events),
  };
}

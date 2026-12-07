/**
 * The scripted runtime of the host-SDK conformance suite: a local HTTP server that answers the
 * SDK's runtime calls, in arrival order (an answer with a `path` only for a request to that
 * path), exactly as a case's `runtime` script says, and records each request as received.
 *
 * It authenticates like the real runtime with the fake runtime's own code from
 * `@eachform/server/testing` (`verifySignature`: the four headers, known key, fresh timestamp,
 * HMAC over the received bytes; `responseMacHeaders`: the response MAC). The full fake runtime
 * (`startFakeRuntime`) only sends documents it validated, so it cannot send the malformed,
 * unauthenticated or mislabelled answers the fail-closed cases need; this server is the
 * scripted twin of the SDK package's own test fake (`packages/server-sdk/src/testing.ts`).
 */

import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { responseMacHeaders, verifySignature } from '@eachform/server/testing';
import type { RecordedRequest } from '@eachform/server/testing';

/** One scripted answer (`schemas/cases.schema.json#/$defs/runtimeAnswer`). */
export interface RuntimeAnswer {
  /** HTTP status. Default 200. */
  readonly status?: number;
  /** A JSON body; the string `<traceId>` anywhere in it becomes the request's trace id. */
  readonly json?: unknown;
  /** Exact body bytes as UTF-8 text (instead of `json`). */
  readonly text?: string;
  /** A protocol fixture file (path below `protocol/fixtures/`) sent as it is. */
  readonly fixture?: string;
  /**
   * Changes to the fixture before it is sent (then re-serialized as JSON): each sets the member
   * at a JSON Pointer (`/payload/generation`) to `value`.
   */
  readonly patch?: readonly { readonly pointer: string; readonly value: unknown }[];
  /**
   * The response MAC: `valid` (default) for a request that verified, `none`, `other-secret`
   * (a MAC under a key the SDK does not hold) or `other-key-id` (a valid MAC labelled with
   * another key id).
   */
  readonly mac?: 'valid' | 'none' | 'other-secret' | 'other-key-id';
  /** `never`: hold the request without answering; `close`: drop the connection. */
  readonly behavior?: 'answer' | 'never' | 'close';
  /**
   * Answer only a request to this path (e.g. `/v1/resolve-navigation`): for calls that send
   * several requests at once, whose arrival order is not fixed. Default: any request.
   */
  readonly path?: string;
  /** Pad the body with trailing spaces (still the same JSON) to this many bytes. */
  readonly padTo?: number;
  /** Extra response headers (e.g. `x-eachform-guard-attestation`), sent as they are. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** A request as the scripted runtime received it, and whether its signature verified. */
export interface ReceivedRequest extends RecordedRequest {
  readonly verified: boolean;
}

export interface ScriptedRuntime {
  readonly url: string;
  readonly requests: ReceivedRequest[];
  /** Requests that arrived after the script ran out (each answered 500 without a MAC). */
  readonly unexpected: number;
  close(): Promise<void>;
}

/** Replaces every string `<traceId>` in `value` with `traceId`. */
function withTraceId(value: unknown, traceId: string): unknown {
  if (value === '<traceId>') return traceId;
  if (Array.isArray(value)) return value.map((item) => withTraceId(item, traceId));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, withTraceId(item, traceId)]),
    );
  }
  return value;
}

/** A fixture's bytes, or with `patch` applied, its JSON re-serialized. */
function fixtureBytes(
  bytes: Uint8Array,
  patch: readonly { readonly pointer: string; readonly value: unknown }[],
): Buffer {
  if (patch.length === 0) return Buffer.from(bytes);
  const document: unknown = JSON.parse(Buffer.from(bytes).toString('utf8'));
  for (const { pointer, value } of patch) {
    const path = pointer
      .split('/')
      .slice(1)
      .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
    const last = path.pop();
    let target: unknown = document;
    for (const part of path) target = Reflect.get(Object(target), part);
    if (last === undefined || typeof target !== 'object' || target === null) {
      throw new TypeError(`cannot patch ${pointer}`);
    }
    Reflect.set(target, last, value);
  }
  return Buffer.from(JSON.stringify(document), 'utf8');
}

/** The trace id a signed request body carries (`context.traceId`), or `''`. */
function traceIdOf(body: Buffer): string {
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    const context: unknown =
      typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'context') : undefined;
    const traceId: unknown =
      typeof context === 'object' && context !== null ? Reflect.get(context, 'traceId') : undefined;
    return typeof traceId === 'string' ? traceId : '';
  } catch {
    return '';
  }
}

/**
 * Starts the scripted runtime on 127.0.0.1 with an ephemeral port. `keyId` and `secret` are the
 * key it holds; `readFixture` loads a `fixture` answer's bytes.
 */
export async function startScriptedRuntime(options: {
  readonly keyId: string;
  readonly secret: Uint8Array;
  readonly script: readonly RuntimeAnswer[];
  readonly readFixture: (path: string) => Uint8Array;
}): Promise<ScriptedRuntime> {
  const { keyId, secret } = options;
  const keys = { [keyId]: secret };
  const otherSecret = Uint8Array.from(randomBytes(32));
  const requests: ReceivedRequest[] = [];
  const sockets = new Set<Socket>();
  const used = new Set<number>();
  let unexpected = 0;

  const server: Server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      const recorded: RecordedRequest = {
        method: incoming.method ?? '',
        path: incoming.url ?? '',
        headers: incoming.headers,
        body: Buffer.concat(chunks),
      };
      const verified = verifySignature(recorded, keys) !== undefined;
      requests.push({ ...recorded, verified });
      // The first unused answer for this request: in script order, by path when it names one.
      const index = options.script.findIndex(
        (candidate, at) =>
          !used.has(at) && (candidate.path === undefined || candidate.path === recorded.path),
      );
      const answer = index === -1 ? undefined : options.script[index];
      if (answer !== undefined) used.add(index);
      if (answer === undefined) {
        unexpected += 1;
        response.writeHead(500).end();
        return;
      }
      if (answer.behavior === 'never') return;
      if (answer.behavior === 'close') {
        incoming.socket.destroy();
        return;
      }
      const status = answer.status ?? 200;
      const body =
        answer.fixture !== undefined
          ? fixtureBytes(options.readFixture(answer.fixture), answer.patch ?? [])
          : answer.text !== undefined
            ? Buffer.from(answer.text, 'utf8')
            : answer.json === undefined
              ? Buffer.alloc(0)
              : Buffer.from(
                  JSON.stringify(withTraceId(answer.json, traceIdOf(recorded.body))),
                  'utf8',
                );
      const padding = Math.max(0, (answer.padTo ?? 0) - body.length);
      const bytes = padding === 0 ? body : Buffer.concat([body, Buffer.alloc(padding, 0x20)]);
      const mac = answer.mac ?? 'valid';
      let macHeaders: Record<string, string> = {};
      if (mac === 'valid' && verified) {
        macHeaders = responseMacHeaders(recorded, keyId, secret, status, bytes);
      } else if (mac === 'other-secret') {
        macHeaders = responseMacHeaders(recorded, keyId, otherSecret, status, bytes);
      } else if (mac === 'other-key-id') {
        macHeaders = {
          ...responseMacHeaders(recorded, keyId, secret, status, bytes),
          'x-eachform-key-id': 'other-key',
        };
      }
      response.writeHead(status, {
        'content-type': 'application/json',
        ...answer.headers,
        ...macHeaders,
      });
      response.end(bytes);
    });
  });
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    get unexpected() {
      return unexpected;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

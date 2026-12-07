/**
 * The authoring engine process's HTTP server (`eachform authoring serve`, ADR-0044): the engine
 * a non-TypeScript host's Studio relay calls over loopback. Every request but `GET /v1/health`
 * must carry the runtime scheme's signature (`auth.ts`); a request that does not verify gets a
 * bare 401 and touches nothing. Bodies are bounded (1 MiB, depth 64) and parsed as strict I-JSON
 * before any route sees them; every answer to a verified request is MAC'd. Logs carry event
 * names, codes and counts, never messages, plans or keys.
 */

import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { checkLimits, parseJson } from '@eachform/protocol';
import type { StudioAuthoring } from '@eachform/server/studio';

import { createVerifier, macHeaders } from './auth.ts';
import type { ReceivedRequest } from './auth.ts';
import { isLoopback } from './config.ts';
import { route } from './routes.ts';
import type { Answer } from './routes.ts';
import { createTurnRegistry } from './turns.ts';
import type { UsageMeter } from './turns.ts';

/** The largest request body: a conversation (≤ 512 KiB) and a save or an edit. */
export const MAX_REQUEST_BYTES: number = 1024 * 1024;
const MAX_DEPTH = 64;
const PREFIX = '/v1/';

export interface AuthoringServerOptions {
  readonly engine: StudioAuthoring;
  readonly keys: ReadonlyMap<string, Uint8Array>;
  readonly host: string;
  /** `0`: any free port (tests). */
  readonly port: number;
  /** Bind a non-loopback address (refused otherwise). */
  readonly allowRemote?: boolean;
  readonly maxTurns: number;
  readonly maxTurnTokens: number;
  /** The meter the engine's adapter reports usage to (`createUsageMeter`). */
  readonly meter: UsageMeter;
  readonly turnTimeoutMs?: number;
  readonly now?: () => number;
  readonly log?: (event: string, fields: Readonly<Record<string, string | number>>) => void;
}

export interface AuthoringServer {
  /** `http://host:port`. */
  readonly url: string;
  readonly port: number;
  readonly close: () => Promise<void>;
}

class TooLarge extends Error {}

function readBody(request: IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const declared = Number(request.headers['content-length'] ?? '0');
    if (declared > MAX_REQUEST_BYTES) {
      reject(new TooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) {
        reject(new TooLarge());
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Uint8Array.from(Buffer.concat(chunks))));
    request.on('error', reject);
  });
}

function send(
  response: ServerResponse,
  answer: Answer,
  mac?: (status: number, body: Uint8Array) => Record<string, string>,
): void {
  const body = Buffer.from(JSON.stringify(answer.body), 'utf8');
  response.writeHead(answer.status, {
    'content-type': 'application/json',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    ...mac?.(answer.status, Uint8Array.from(body)),
  });
  response.end(body);
}

/** Starts the server; resolves once it listens. */
export async function startAuthoringServer(
  options: AuthoringServerOptions,
): Promise<AuthoringServer> {
  if (!isLoopback(options.host) && options.allowRemote !== true) {
    throw new TypeError(`refusing to listen on ${options.host}: not a loopback address`);
  }
  if (options.keys.size === 0) throw new TypeError('the engine process needs at least one key');
  const verifier = createVerifier(options.keys, options.now);
  const turns = createTurnRegistry({
    engine: options.engine,
    maxTurns: options.maxTurns,
    maxTurnTokens: options.maxTurnTokens,
    meter: options.meter,
    ...(options.turnTimeoutMs === undefined ? {} : { turnTimeoutMs: options.turnTimeoutMs }),
    ...(options.log === undefined ? {} : { log: options.log }),
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? '';
    const path = request.url ?? '';
    if (path === '/v1/health') {
      send(response, method === 'GET' ? { status: 200, body: { status: 'ok' } } : status405());
      return;
    }
    let body: Uint8Array;
    try {
      body = await readBody(request);
    } catch (failure) {
      send(response, failure instanceof TooLarge ? status(413, 'payload_too_large') : status400());
      return;
    }
    const received: ReceivedRequest = { method, path, headers: request.headers, body };
    const verified = verifier.verify(received);
    if (!verified) {
      options.log?.('studio.engine.unauthenticated', { method });
      send(response, status(401, 'unauthenticated'));
      return;
    }
    const mac = (code: number, bytes: Uint8Array) => macHeaders(received, verified, code, bytes);
    if (!path.startsWith(PREFIX)) {
      send(response, status(404, 'not_found'), mac);
      return;
    }
    let parsed: unknown = {};
    if (body.length > 0) {
      try {
        checkLimits(body, { maxBytes: MAX_REQUEST_BYTES, maxDepth: MAX_DEPTH });
        parsed = parseJson(body);
      } catch {
        send(response, status400(), mac);
        return;
      }
    }
    let answer: Answer;
    try {
      answer = await route(
        { engine: options.engine, turns },
        method,
        path.slice(PREFIX.length).split('/'),
        parsed,
      );
    } catch {
      // A conversation the engine cannot read (malformed members): nothing ran.
      answer = status400();
    }
    send(response, answer, mac);
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) send(response, status(500, 'internal'));
      else response.destroy();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new TypeError('not a TCP server');
  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  return {
    url: `http://${host}:${address.port}`,
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        turns.close();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const status = (code: number, error: string): Answer => ({ status: code, body: { error } });
const status400 = (): Answer => status(400, 'bad_request');
const status405 = (): Answer => status(405, 'method_not_allowed');

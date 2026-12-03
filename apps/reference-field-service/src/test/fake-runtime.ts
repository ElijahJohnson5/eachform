// A stand-in for the Adaptive runtime sidecar in the app's own tests: a local HTTP server that
// checks request signatures like the runtime does, answers `evaluate-guard` with a decision the
// test picks, and MACs every answer to a verified request like the runtime does (the SDK treats
// an unMACed 200 as unavailable). The real runtime is exercised by tests/e2e.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  SIGNED_REQUEST_HEADERS,
  SIGNED_RESPONSE_HEADERS,
  bodySha256Hex,
  deriveResponseKey,
  responseSigningString,
  signResponse,
  signingString,
  verify,
} from '@adaptive/protocol/signing';

export type FakeDecision =
  | { readonly outcome: 'allowed' }
  | { readonly outcome: 'denied'; readonly reasonCode: string; readonly message: string }
  | { readonly outcome: 'unavailable' }
  | { readonly status: number };

export interface GuardCall {
  readonly hook: string;
  readonly context: { tenantId: string; actor: { id: string; roles: string[] } };
  readonly input: unknown;
}

export interface FakeRuntime {
  url: string;
  readonly keyId: string;
  readonly secret: string;
  /** Envelopes received by `evaluate-guard`, oldest first. */
  readonly calls: GuardCall[];
  /** Decides each call; `allowed` by default. */
  decide: (call: GuardCall) => FakeDecision;
}

function header(request: IncomingMessage, name: string): string {
  const value = request.headers[name];
  return typeof value === 'string' ? value : '';
}

function signedCorrectly(request: IncomingMessage, body: Buffer, secret: Buffer): boolean {
  try {
    const input = signingString(
      request.method ?? '',
      request.url ?? '',
      header(request, SIGNED_REQUEST_HEADERS.timestamp),
      header(request, SIGNED_REQUEST_HEADERS.nonce),
      bodySha256Hex(body),
    );
    return verify(secret, input, header(request, SIGNED_REQUEST_HEADERS.signature));
  } catch {
    return false;
  }
}

/** The verified request a response answers, for the response MAC. */
interface Sealed {
  readonly key: Uint8Array;
  readonly keyId: string;
  readonly request: IncomingMessage;
  readonly requestBody: Buffer;
}

function reply(response: ServerResponse, status: number, payload?: unknown, seal?: Sealed): void {
  const bytes = Buffer.from(payload === undefined ? '' : JSON.stringify(payload), 'utf8');
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (seal !== undefined) {
    const mac = signResponse(
      seal.key,
      responseSigningString({
        keyId: seal.keyId,
        status,
        method: seal.request.method ?? '',
        path: seal.request.url ?? '',
        timestamp: header(seal.request, SIGNED_REQUEST_HEADERS.timestamp),
        nonce: header(seal.request, SIGNED_REQUEST_HEADERS.nonce),
        requestBodySha256: bodySha256Hex(seal.requestBody),
        responseBodySha256: bodySha256Hex(bytes),
      }),
    );
    headers[SIGNED_RESPONSE_HEADERS.keyId] = seal.keyId;
    headers[SIGNED_RESPONSE_HEADERS.signature] = mac; // `v1=<hex>`
  }
  response.writeHead(status, headers);
  response.end(bytes);
}

/** Starts the fake runtime on an ephemeral loopback port. */
export async function startFakeRuntime(): Promise<FakeRuntime> {
  const secretBytes = randomBytes(32);
  const responseKey = deriveResponseKey(secretBytes);
  const runtime: FakeRuntime = {
    url: '',
    keyId: 'test-1',
    secret: secretBytes.toString('hex'),
    calls: [],
    decide: () => ({ outcome: 'allowed' }),
  };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      if (
        header(request, SIGNED_REQUEST_HEADERS.keyId) !== runtime.keyId ||
        !signedCorrectly(request, body, secretBytes)
      ) {
        reply(response, 401);
        return;
      }
      if (request.url !== '/v1/evaluate-guard') {
        reply(response, 404);
        return;
      }
      // Verified: every answer from here on carries the response MAC.
      const seal: Sealed = { key: responseKey, keyId: runtime.keyId, request, requestBody: body };
      const envelope: GuardCall & { context: { traceId: string } } = JSON.parse(
        body.toString('utf8'),
      );
      const call = { hook: envelope.hook, context: envelope.context, input: envelope.input };
      runtime.calls.push(call);
      const decision = runtime.decide(call);
      if ('status' in decision) {
        reply(response, decision.status, undefined, seal);
        return;
      }
      const common = { generation: 1, traceId: envelope.context.traceId };
      if (decision.outcome === 'allowed')
        reply(response, 200, { outcome: 'allowed', reasons: [], ...common }, seal);
      else if (decision.outcome === 'denied') {
        const { reasonCode, message } = decision;
        const reasons = [{ feature: 'installation-compliance', reasonCode, message }];
        reply(response, 200, { outcome: 'denied', reasons, ...common }, seal);
      } else {
        const unavailable = { kind: 'trap', feature: 'installation-compliance' };
        reply(response, 200, { outcome: 'unavailable', unavailable, reasons: [], ...common }, seal);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  runtime.url = `http://127.0.0.1:${address.port}`;
  return runtime;
}

// The runtime client over `https:` (ADR-0010): TLS 1.3 with post-quantum key exchange or nothing.

import { createServer } from 'node:https';
import type { Server } from 'node:https';
import type { TlsOptions } from 'node:tls';

import {
  SIGNED_REQUEST_HEADERS,
  SIGNED_RESPONSE_HEADERS,
  bodySha256Hex,
  deriveResponseKey,
  responseSigningString,
  signResponse,
} from '@adaptive/protocol/signing';
import { afterEach, describe, expect, it } from 'vitest';

import { callRuntime, resolveRuntimeConfig } from './runtime-client.ts';
import type { RuntimeCallResult } from './runtime-client.ts';
import { createTestPki, listeningPort } from './test-pki.ts';
import type { TestPki } from './test-pki.ts';
import { TEST_KEY_ID, TEST_SECRET, TEST_SECRET_HEX } from './testing.ts';

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** An HTTPS "runtime" whose /v1/health answers 200 `{"status":"ok"}`. */
async function startHttpsRuntime(pki: TestPki, options: TlsOptions = {}): Promise<string> {
  const server = createServer({ cert: pki.cert, key: pki.key, ...options }, (request, response) => {
    response.writeHead(request.url === '/v1/health' ? 200 : 404, {
      'content-type': 'application/json',
    });
    response.end('{"status":"ok"}');
  });
  server.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return `https://localhost:${listeningPort(server)}`;
}

function health(url: string, pki: TestPki): Promise<RuntimeCallResult> {
  const runtime = resolveRuntimeConfig({
    url,
    keyId: TEST_KEY_ID,
    secret: TEST_SECRET_HEX,
    tls: { ca: pki.ca },
  });
  return callRuntime(runtime, {
    method: 'GET',
    path: '/v1/health',
    signed: false,
    deadline: Date.now() + 5_000,
    maxResponseBytes: 1024,
  });
}

describe.each(['ecdsa-p256', 'ml-dsa-65'] as const)('an https runtime (%s certificate)', (alg) => {
  const pki = createTestPki(alg);

  it('is reachable over TLS 1.3 with X25519MLKEM768 (the only group the server allows)', async () => {
    const url = await startHttpsRuntime(pki, {
      minVersion: 'TLSv1.3',
      ecdhCurve: 'X25519MLKEM768',
    });
    await expect(health(url, pki)).resolves.toEqual({
      ok: true,
      body: new TextEncoder().encode('{"status":"ok"}'),
    });
  });

  it('is unreachable when it only speaks TLS 1.2', async () => {
    const url = await startHttpsRuntime(pki, { maxVersion: 'TLSv1.2' });
    await expect(health(url, pki)).resolves.toMatchObject({
      ok: false,
      kind: 'unreachable',
      detail: 'EPROTO', // the protocol_version alert, as node:https reports it
    });
  });

  it('is unreachable when it only offers classical key exchange', async () => {
    const url = await startHttpsRuntime(pki, { ecdhCurve: 'X25519:P-256' });
    await expect(health(url, pki)).resolves.toMatchObject({ ok: false, kind: 'unreachable' });
  });

  it('is unreachable with a certificate from another CA', async () => {
    const url = await startHttpsRuntime(createTestPki(alg));
    await expect(health(url, pki)).resolves.toMatchObject({ ok: false, kind: 'unreachable' });
  });
});

/**
 * An HTTPS "runtime" answering every POST with a fixed 200 body. With `mac`, it seals the reply
 * like the real runtime (response MAC bound to the verified request); without, it sends the
 * same bytes unsealed, as an impostor would.
 */
async function startSignedHttpsRuntime(pki: TestPki, mac: boolean): Promise<string> {
  const responseKey = deriveResponseKey(TEST_SECRET);
  const server = createServer(
    { cert: pki.cert, key: pki.key, minVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768' },
    (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.from('{"outcome":"allowed"}');
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (mac) {
          const header = (name: string): string => String(request.headers[name] ?? '');
          headers[SIGNED_RESPONSE_HEADERS.keyId] = TEST_KEY_ID;
          headers[SIGNED_RESPONSE_HEADERS.signature] = signResponse(
            responseKey,
            responseSigningString({
              keyId: TEST_KEY_ID,
              status: 200,
              method: request.method ?? '',
              path: request.url ?? '',
              timestamp: header(SIGNED_REQUEST_HEADERS.timestamp),
              nonce: header(SIGNED_REQUEST_HEADERS.nonce),
              requestBodySha256: bodySha256Hex(Buffer.concat(chunks)),
              responseBodySha256: bodySha256Hex(body),
            }),
          );
        }
        response.writeHead(200, headers);
        response.end(body);
      });
    },
  );
  server.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return `https://localhost:${listeningPort(server)}`;
}

function signedCall(url: string, pki: TestPki): Promise<RuntimeCallResult> {
  const runtime = resolveRuntimeConfig({
    url,
    keyId: TEST_KEY_ID,
    secret: TEST_SECRET_HEX,
    tls: { ca: pki.ca },
  });
  return callRuntime(runtime, {
    method: 'POST',
    path: '/v1/evaluate-guard',
    body: new TextEncoder().encode('{}'),
    signed: true,
    deadline: Date.now() + 5_000,
    maxResponseBytes: 1024,
  });
}

// TLS is defense in depth: over https the response MAC is still required (H4a x H5).
describe('a signed call to an https runtime', () => {
  const pki = createTestPki('ecdsa-p256');

  it('accepts a 200 whose response MAC verifies', async () => {
    const url = await startSignedHttpsRuntime(pki, true);
    await expect(signedCall(url, pki)).resolves.toEqual({
      ok: true,
      body: new TextEncoder().encode('{"outcome":"allowed"}'),
    });
  });

  it('rejects the same 200 without a response MAC', async () => {
    const url = await startSignedHttpsRuntime(pki, false);
    await expect(signedCall(url, pki)).resolves.toMatchObject({
      ok: false,
      kind: 'unauthenticated_response',
    });
  });
});

describe('resolveRuntimeConfig', () => {
  it('rejects TLS settings for an http runtime URL', () => {
    expect(() =>
      resolveRuntimeConfig({
        url: 'http://127.0.0.1:7171',
        keyId: TEST_KEY_ID,
        secret: TEST_SECRET_HEX,
        tls: {},
      }),
    ).toThrow('runtime.tls needs an https runtime.url');
  });

  it('keeps plain fetch for http (the default loopback link, authenticated by MACs)', () => {
    const runtime = resolveRuntimeConfig({
      url: 'http://127.0.0.1:7171',
      keyId: TEST_KEY_ID,
      secret: TEST_SECRET_HEX,
    });
    expect(runtime.httpsAgent).toBeUndefined();
  });
});

// The authoring engine process (ADR-0044): signed requests only, MAC'd answers, bounded turns
// read by long polling, stop, the per-turn token cap, and the loopback-only default.
import { randomBytes } from 'node:crypto';

import {
  SIGNED_REQUEST_HEADERS,
  SIGNED_RESPONSE_HEADERS,
  bodySha256Hex,
  deriveResponseKey,
  responseSigningString,
  sign,
  signingString,
  verifyResponse,
} from '@eachform/protocol/signing';
import { BLANK_BASE } from '@eachform/server/studio';
import type { AuthoringConversation, StudioAuthoring } from '@eachform/server/studio';
import { afterEach, describe, expect, it } from 'vitest';

import { serveSettings } from './config.ts';
import { startAuthoringServer } from './server.ts';
import type { AuthoringServer } from './server.ts';
import { createUsageMeter } from './turns.ts';
import type { UsageMeter } from './turns.ts';

const secret = Uint8Array.from(randomBytes(32));
const keys = new Map([['relay-1', secret]]);
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const turnId = '5f0c6a2e-1b3d-4c5e-8f9a-0b1c2d3e4f50';

const conversation: AuthoringConversation = {
  id: '01980000-0000-7000-8000-0000000000aa',
  tenant: 'tenant-a',
  feature: 'equipment-management',
  version: 3,
  state: 'open',
  base: { ...BLANK_BASE, version: '1.0.0' },
  installed: null,
  pins: { catalog: digest('c'), contract: digest('d') },
  authorTurns: 0,
  maxAuthorTurns: 20,
  turns: [],
  draft: null,
  candidates: [],
  history: [],
};

type Gate = { release: () => void; wait: Promise<void> };
function gate(): Gate {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { release: resolve, wait: promise };
}

function engine(meter: UsageMeter, hold?: Gate): StudioAuthoring {
  return {
    pins: { catalog: digest('c'), contract: digest('d') },
    places: ['job.details.sidebar'],
    view: (c) => ({ id: c.id, version: c.version }),
    async respond({ expectedVersion, signal, onEvent }) {
      onEvent?.({ kind: 'status', text: 'Reading the draft…' });
      onEvent?.({ kind: 'ops', lines: ['Added a field'], planDigest: digest('e'), preview: null });
      meter.onUsage({
        model: 'scripted',
        inputTokens: 600,
        outputTokens: 100,
        cacheReadTokens: 0,
        milliseconds: 1,
      });
      if (hold) {
        await Promise.race([
          hold.wait,
          new Promise((_, reject) => {
            if (signal.aborted) reject(new Error('aborted'));
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          }),
        ]);
      }
      return { kind: 'refuse', refusal: { code: 'stale_draft', message: `v${expectedVersion}` } };
    },
    edit: () => ({ kind: 'refuse', refusal: { code: 'edit', message: 'edit' } }),
    prepareCandidate: () => ({ kind: 'refuse', refusal: { code: 'candidate', message: 'c' } }),
  };
}

let running: AuthoringServer | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
});

async function start(options: { hold?: Gate; maxTurns?: number; maxTurnTokens?: number } = {}) {
  const meter = createUsageMeter();
  running = await startAuthoringServer({
    engine: engine(meter, options.hold),
    keys,
    host: '127.0.0.1',
    port: 0,
    maxTurns: options.maxTurns ?? 4,
    maxTurnTokens: options.maxTurnTokens ?? 10_000,
    meter,
  });
  return running;
}

interface Signed {
  readonly status: number;
  readonly json: unknown;
  readonly macValid: boolean;
}

async function call(
  server: AuthoringServer,
  method: string,
  path: string,
  body?: unknown,
  options: { nonce?: string; key?: Uint8Array } = {},
): Promise<Signed> {
  const bytes = body === undefined ? '' : JSON.stringify(body);
  const timestamp = String(Date.now());
  const nonce = options.nonce ?? randomBytes(16).toString('hex');
  const bodySha256 = bodySha256Hex(bytes);
  const signature = sign(
    options.key ?? secret,
    signingString(method, path, timestamp, nonce, bodySha256),
  );
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers: {
      [SIGNED_REQUEST_HEADERS.keyId]: 'relay-1',
      [SIGNED_REQUEST_HEADERS.timestamp]: timestamp,
      [SIGNED_REQUEST_HEADERS.nonce]: nonce,
      [SIGNED_REQUEST_HEADERS.signature]: signature,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: bytes }),
  });
  const text = await response.text();
  const input = responseSigningString({
    keyId: 'relay-1',
    status: response.status,
    method,
    path,
    timestamp,
    nonce,
    requestBodySha256: bodySha256,
    responseBodySha256: bodySha256Hex(text),
  });
  return {
    status: response.status,
    json: JSON.parse(text),
    macValid: verifyResponse(
      deriveResponseKey(secret),
      input,
      response.headers.get(SIGNED_RESPONSE_HEADERS.signature),
    ),
  };
}

async function poll(server: AuthoringServer, after = 0): Promise<Signed> {
  return call(server, 'POST', `/v1/turns/${turnId}/events`, { after, waitMs: 2000 });
}

const isDone = (json: unknown): boolean =>
  typeof json === 'object' && json !== null && Reflect.get(json, 'done') === true;

/** Polls until the turn has its result. */
async function ended(server: AuthoringServer): Promise<Signed> {
  const answer = await poll(server);
  return isDone(answer.json) ? answer : ended(server);
}

describe('authoring engine process', () => {
  it('answers health unsigned and nothing else', async () => {
    const server = await start();
    const health = await fetch(`${server.url}/v1/health`);
    expect(await health.json()).toEqual({ status: 'ok' });
    const unsigned = await fetch(`${server.url}/v1/describe`);
    expect(unsigned.status).toBe(401);
    expect(unsigned.headers.get(SIGNED_RESPONSE_HEADERS.signature)).toBeNull();
  });

  it('describes the engine with a MAC, and refuses a replay or another key', async () => {
    const server = await start();
    const nonce = randomBytes(16).toString('hex');
    const described = await call(server, 'GET', '/v1/describe', undefined, { nonce });
    expect(described).toEqual({
      status: 200,
      json: {
        protocol: 1,
        pins: { catalog: digest('c'), contract: digest('d') },
        places: ['job.details.sidebar'],
      },
      macValid: true,
    });
    expect((await call(server, 'GET', '/v1/describe', undefined, { nonce })).status).toBe(401);
    const other = Uint8Array.from(randomBytes(32));
    expect((await call(server, 'GET', '/v1/describe', undefined, { key: other })).status).toBe(401);
  });

  it('runs view, edit and candidate as the engine does', async () => {
    const server = await start();
    expect((await call(server, 'POST', '/v1/view', { conversation })).json).toEqual({
      view: { id: conversation.id, version: 3 },
    });
    const edited = await call(server, 'POST', '/v1/edit', {
      conversation,
      expectedVersion: 3,
      edit: { ops: { opsVersion: 1, ops: [] } },
    });
    expect(edited.json).toEqual({
      response: { kind: 'refuse', refusal: { code: 'edit', message: 'edit' } },
    });
    const bad = await call(server, 'POST', '/v1/view', { conversation, extra: 1 });
    expect(bad).toMatchObject({ status: 400, json: { error: 'bad_request' }, macValid: true });
  });

  it('runs a turn, streams its events by long poll and ends with the engine answer', async () => {
    const server = await start();
    const body = { turnId, conversation, message: 'Add a field', expectedVersion: 3 };
    expect((await call(server, 'POST', '/v1/turns', body)).json).toEqual({
      turnId,
      state: 'started',
    });
    expect((await call(server, 'POST', '/v1/turns', body)).json).toEqual({
      turnId,
      state: 'running',
    });
    const answer = await ended(server);
    expect(answer.json).toEqual({
      events: [
        { id: 1, kind: 'status', text: 'Reading the draft…' },
        { id: 2, kind: 'ops', lines: ['Added a field'], planDigest: digest('e'), preview: null },
      ],
      done: true,
      result: { kind: 'refuse', refusal: { code: 'stale_draft', message: 'v3' } },
    });
    expect((await poll(server, 2)).json).toMatchObject({ events: [], done: true });
  });

  it('stops a running turn, which then ends failed whatever the engine answers', async () => {
    const hold = gate();
    const server = await start({ hold });
    await call(server, 'POST', '/v1/turns', {
      turnId,
      conversation,
      message: 'Add a field',
      expectedVersion: 3,
    });
    expect((await call(server, 'POST', `/v1/turns/${turnId}/stop`, {})).json).toEqual({
      turnId,
      stopped: true,
    });
    hold.release();
    const answer = await ended(server);
    expect(answer.json).toMatchObject({ result: { kind: 'failed', code: 'stopped' } });
  });

  it('ends a turn over its token budget as failed', async () => {
    const hold = gate();
    const server = await start({ hold, maxTurnTokens: 500 });
    await call(server, 'POST', '/v1/turns', {
      turnId,
      conversation,
      message: 'Add a field',
      expectedVersion: 3,
    });
    const answer = await ended(server);
    expect(answer.json).toMatchObject({ result: { kind: 'failed', code: 'budget' } });
  });

  it('is busy past its running-turn limit, and bounds bodies', async () => {
    const hold = gate();
    const server = await start({ hold, maxTurns: 1 });
    const first = { turnId, conversation, message: 'one', expectedVersion: 3 };
    await call(server, 'POST', '/v1/turns', first);
    const second = { ...first, turnId: '5f0c6a2e-1b3d-4c5e-8f9a-0b1c2d3e4f51' };
    expect(await call(server, 'POST', '/v1/turns', second)).toMatchObject({
      status: 503,
      json: { error: 'busy' },
      macValid: true,
    });
    hold.release();
    const huge = await call(server, 'POST', '/v1/view', { conversation, pad: 'x'.repeat(1 << 21) });
    expect(huge.status).toBe(413);
    expect((await call(server, 'POST', '/v1/turns/nope/events', {})).status).toBe(404);
  });
});

describe('engine process settings', () => {
  const key = `relay-1:${'ab'.repeat(32)}`;

  it('listens on loopback by default and refuses another address unless allowed', () => {
    const settings = serveSettings({ EACHFORM_AUTHORING_KEYS: key });
    expect(settings).toMatchObject({ host: '127.0.0.1', port: 8790, maxToolCalls: 12 });
    expect(() =>
      serveSettings({ EACHFORM_AUTHORING_KEYS: key, EACHFORM_AUTHORING_LISTEN: '0.0.0.0:8790' }),
    ).toThrow(/not a loopback address/u);
    expect(
      serveSettings(
        { EACHFORM_AUTHORING_KEYS: key, EACHFORM_AUTHORING_LISTEN: '0.0.0.0:8790' },
        { allowRemote: true },
      ).host,
    ).toBe('0.0.0.0');
    expect(serveSettings({ EACHFORM_AUTHORING_KEYS: key }, { listen: '[::1]:9000' })).toMatchObject(
      { host: '::1', port: 9000 },
    );
  });

  it('needs well-formed keys and bounded limits, and never echoes a value', () => {
    expect(() => serveSettings({})).toThrow(/EACHFORM_AUTHORING_KEYS is not set/u);
    expect(() => serveSettings({ EACHFORM_AUTHORING_KEYS: 'relay-1:abcd' })).toThrow(
      /^EACHFORM_AUTHORING_KEYS is malformed/u,
    );
    expect(() =>
      serveSettings({ EACHFORM_AUTHORING_KEYS: key, EACHFORM_AUTHORING_MAX_TOOL_CALLS: '13' }),
    ).toThrow(/1 to 12/u);
  });
});

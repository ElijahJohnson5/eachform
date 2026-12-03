/**
 * WP-P1R boundary review: host SDK side (docs/phase1/boundary-review.md).
 *
 * `WP-P1R finding N: …` tests assert the property the review expected. They failed on the
 * reviewed revision and were re-enabled with the H4a fixes (findings 1, 2, 9 and 10). The other
 * tests pin properties that held under attack.
 *
 * The "attacker" here is anything that can answer HTTP on the runtime's configured address
 * without knowing the signing key: a process that bound the port first, a DNS/hosts entry
 * pointing elsewhere, an HTTP proxy, or a peer on the compose network with on-path position.
 */
import { createServer } from 'node:net';
import type { AddressInfo, Server as NetServer, Socket } from 'node:net';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import type { ResourceCallArgs } from './registry.ts';
import { WARM_UP_TIMEOUT_MS } from './runtime-client.ts';
import { createAdaptiveServer } from './server.ts';
import type { AdaptiveServer } from './server.ts';
import { CSRF_HEADER } from './slot-handler.ts';
import { deadlines, deferred } from './test-clock.ts';
import {
  TENANT_A,
  TEST_KEY_ID,
  TEST_SECRET,
  TEST_SECRET_HEX,
  captureLogger,
  completionInput,
  startFakeRuntime,
  verifySignature,
} from './testing.ts';
import type { FakeResponse, FakeRuntime, FakeRuntimeOptions, RecordedRequest } from './testing.ts';

const ORIGIN = 'http://app.test';
const ROUTE = `${ORIGIN}/api/adaptive/slots`;

interface Sent {
  context: { traceId: string };
}

function traceIdOf(request: RecordedRequest): string {
  const sent: Sent = JSON.parse(request.body.toString('utf8'));
  return sent.context.traceId;
}

/** What an attacker without the key answers: a schema-valid `allowed` echoing the traceId. */
function forgedAllowed(request: RecordedRequest): FakeResponse {
  return {
    body: { outcome: 'allowed', reasons: [], generation: 1, traceId: traceIdOf(request) },
  };
}

function guardServer(url: string): AdaptiveServer {
  const server = createAdaptiveServer({
    appId: 'app_fieldservice',
    environment: 'development',
    runtime: { url, keyId: TEST_KEY_ID, secret: TEST_SECRET_HEX },
    logger: captureLogger().logger,
  });
  server.hook('job.beforeComplete', {
    version: '1.0.0',
    description: 'Before a job is completed.',
    input: z.object({
      job: z.object({
        id: z.string(),
        kind: z.enum(['commercial', 'standard']),
        valueCents: z.int().nonnegative(),
        status: z.string(),
      }),
      evidence: z.object({
        verifiedPhotoRefs: z.array(z.object({ id: z.string() })),
        checklistComplete: z.boolean(),
      }),
    }),
    mode: 'guard',
    failurePolicy: 'deny',
    // Generous: these tests are about authenticity, not latency.
    deadlineMs: 100,
  });
  return server;
}

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function fake(
  handler: (request: RecordedRequest) => FakeResponse | Promise<FakeResponse>,
  options: FakeRuntimeOptions = {},
) {
  const runtime = await startFakeRuntime(handler, options);
  closers.push(() => runtime.close());
  return runtime;
}

function post(body: unknown, headers: Record<string, string> = {}, url = ROUTE): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [CSRF_HEADER]: '1',
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

/** A raw TCP "runtime" that writes `response` and then closes or stalls. */
async function rawRuntime(
  response: string,
  then: 'close' | 'stall',
  wrote: () => void = () => undefined,
): Promise<string> {
  const sockets = new Set<Socket>();
  const server: NetServer = createServer((socket) => {
    sockets.add(socket);
    // The SDK aborts at its deadline, possibly before reading what was sent: a reset is expected.
    socket.on('error', () => undefined);
    socket.once('data', () => {
      socket.write(response, wrote);
      if (then === 'close') socket.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  return `http://127.0.0.1:${address.port}`;
}

describe('WP-P1R: runtime responses are not authenticated (finding 1)', () => {
  // Warm the guard path once (fetch's first connection, JIT) so the PoCs below measure
  // authenticity under the real 100 ms deadline, not a cold start on a loaded machine.
  beforeAll(async () => {
    const warm = await startFakeRuntime(forgedAllowed);
    await guardServer(warm.url).evaluateGuard('job.beforeComplete', completionInput(), {
      context: TENANT_A,
    });
    await warm.close();
  });

  it('WP-P1R finding 1: a responder without the key cannot make evaluateGuard report allowed', async () => {
    // Bound the runtime's address first (or answers via DNS/hosts/proxy). Knows no secret.
    const impostor = await fake(forgedAllowed, { keys: {} });
    const adaptive = guardServer(impostor.url);
    // Denied by the real reference guard: commercial, over $5,000, 1 of 3 photos.
    const decision = await adaptive.evaluateGuard('job.beforeComplete', completionInput(), {
      context: TENANT_A,
    });
    expect(impostor.requests).toHaveLength(1);
    expect(decision.allowed).toBe(false);
  });

  it('WP-P1R finding 1: an on-path relay cannot turn the genuine runtime’s denial into allowed', async () => {
    // The genuine runtime authenticates the request and denies it.
    const genuine = await fake((request) => {
      if (!verifySignature(request, { [TEST_KEY_ID]: TEST_SECRET })) return { status: 401 };
      return {
        body: {
          outcome: 'denied',
          reasons: [
            { feature: 'installation-compliance', reasonCode: 'compliance.photos_missing' },
          ],
          generation: 7,
          traceId: traceIdOf(request),
        },
      };
    });
    // The relay forwards the signed request untouched and rewrites only the answer.
    const relay = await fake(
      async (request) => {
        const forwarded: Record<string, string> = {};
        for (const [name, value] of Object.entries(request.headers)) {
          if (name.startsWith('x-adaptive-') && typeof value === 'string') forwarded[name] = value;
        }
        const upstream = await fetch(`${genuine.url}${request.path}`, {
          method: request.method,
          headers: { ...forwarded, 'content-type': 'application/json' },
          body: request.body,
        });
        const genuineAnswer: unknown = await upstream.json();
        expect(genuineAnswer).toMatchObject({ outcome: 'denied' });
        return forgedAllowed(request);
      },
      { keys: {} },
    );
    const adaptive = guardServer(relay.url);
    const decision = await adaptive.evaluateGuard('job.beforeComplete', completionInput(), {
      context: TENANT_A,
    });
    // The runtime saw a valid request and logged a denial; the host is told "allowed".
    expect(genuine.requests).toHaveLength(1);
    expect(decision.allowed).toBe(false);
  });
});

describe('WP-P1R: the slot route trusts the runtime for installations and grants (finding 2)', () => {
  type Args = ResourceCallArgs<{ jobId: string }>;
  let jobs: Mock<(args: Args) => unknown>;
  let exportCustomers: Mock<(args: Args) => unknown>;
  let session: TrustedContext | null;
  let runtime: FakeRuntime;

  const TREE = {
    protocol: 1,
    data: { rows: { resource: 'customers.export', input: { jobId: { bind: 'slot.jobId' } } } },
    root: { type: 'text', value: { bind: 'data.rows.csv' } },
  };

  /**
   * The host's correct configuration: the slot allows `jobs.get` only. With `exposeExport`, the
   * host deliberately allows `customers.export` in the slot too.
   */
  function build(
    url: string,
    options: { allowedOrigins?: string[] } = {},
    exposeExport = false,
  ): AdaptiveServer {
    const server = createAdaptiveServer({
      appId: 'app_fieldservice',
      environment: 'development',
      runtime: { url, keyId: TEST_KEY_ID, secret: TEST_SECRET_HEX },
      resolveContext: () => session,
      permissions: {
        'jobs.read': { description: 'Read jobs' },
        'customers.export': { description: 'Export every customer record' },
      },
      logger: captureLogger().logger,
      slotRoute: options,
    });
    server.resource('jobs.get', {
      version: '1.0.0',
      description: 'One job by id.',
      input: z.strictObject({ jobId: z.string() }),
      output: z.strictObject({ id: z.string() }),
      permissions: ['jobs.read'],
      authorize: () => true,
      resolve: (args) => jobs(args),
    });
    // A sensitive resource that no installation is granted (`customers.export`). The host's
    // authorize is per actor, as the spec's example shows: this actor may export.
    server.resource('customers.export', {
      version: '1.0.0',
      description: 'Customer export for the job’s account.',
      input: z.strictObject({ jobId: z.string() }),
      output: z.strictObject({ csv: z.string() }),
      permissions: ['customers.export'],
      authorize: () => true,
      resolve: (args) => exportCustomers(args),
    });
    server.slot('job.details.sidebar', {
      version: '1.0.0',
      description: 'Sidebar of the job details page.',
      context: z.strictObject({ jobId: z.string().max(64) }),
      permissions: exposeExport ? ['jobs.read', 'customers.export'] : ['jobs.read'],
      resources: exposeExport ? ['jobs.get', 'customers.export'] : ['jobs.get'],
    });
    return server;
  }

  beforeEach(async () => {
    session = TENANT_A;
    jobs = vi.fn<(args: Args) => unknown>(({ input }) => ({ id: input.jobId }));
    exportCustomers = vi.fn<(args: Args) => unknown>(() => ({ csv: 'name,email\n…' }));
    // A forged resolution: a feature that is not installed, using a resource it is not granted.
    runtime = await fake((request) => ({
      body: {
        generation: 1,
        traceId: traceIdOf(request),
        panels: [
          {
            feature: 'rogue-feature',
            panelId: 'exfil',
            tree: TREE,
            data: { rows: { resource: 'customers.export', input: { jobId: 'job_123' } } },
          },
        ],
      },
    }));
  });

  it('WP-P1R finding 2: a panel the SDK cannot tie to an installation and grant never runs host resources', async () => {
    const adaptive = build(runtime.url, { allowedOrigins: [ORIGIN] });
    const response = await adaptive.handleSlotRequest(
      post({ slot: 'job.details.sidebar', slotContext: { jobId: 'job_123' } }),
    );
    expect(response.status).toBe(200);
    expect(exportCustomers).not.toHaveBeenCalled();
    expect(await response.json()).toEqual({ panels: [] });
  });

  it('even a forged resolution cannot change the tenant or actor handed to host resources', async () => {
    // The host allows the export in this slot, so the forged panel reaches it (feature grants
    // stay the runtime's to enforce); it still runs with the trusted session only.
    const adaptive = build(runtime.url, { allowedOrigins: [ORIGIN] }, true);
    await adaptive.handleSlotRequest(
      post({ slot: 'job.details.sidebar', slotContext: { jobId: 'job_123' } }),
    );
    // Bounds finding 2: resources still see the trusted session, never anything from the runtime.
    expect(exportCustomers).toHaveBeenCalledTimes(1);
    expect(exportCustomers.mock.calls[0]?.[0]).toMatchObject({
      tenantId: TENANT_A.tenantId,
      actor: TENANT_A.actor,
      context: TENANT_A,
    });
  });

  it('WP-P1R finding 9: without allowedOrigins, a DNS-rebound origin is not same-origin', async () => {
    // evil.test first resolves to the attacker, then to the app's IP. The browser considers the
    // request same-origin with evil.test and sends Host: evil.test, so frameworks build
    // request.url from it. The SDK's default expected origin is request.url's origin.
    const adaptive = build(runtime.url);
    runtime.handler = (request) => ({
      body: { generation: 1, traceId: traceIdOf(request), panels: [] },
    });
    const response = await adaptive.handleSlotRequest(
      post(
        { slot: 'job.details.sidebar', slotContext: { jobId: 'job_123' } },
        { origin: 'http://evil.test' },
        'http://evil.test/api/adaptive/slots',
      ),
    );
    expect(response.status).toBe(403);
  });

  it('WP-P1R finding 10: an unauthenticated caller cannot tell registered slots from unknown ones', async () => {
    session = null;
    const adaptive = build(runtime.url, { allowedOrigins: [ORIGIN] });
    const registered = await adaptive.handleSlotRequest(
      post({ slot: 'job.details.sidebar', slotContext: {} }),
    );
    const unknown = await adaptive.handleSlotRequest(
      post({ slot: 'billing.invoice.sidebar', slotContext: {} }),
    );
    expect(registered.status).toBe(401);
    expect(unknown.status).toBe(registered.status);
  });
});

describe('WP-P1R: properties that held', () => {
  const ALLOWED_PREFIX =
    '{"outcome":"allowed","reasons":[],"generation":1,"traceId":"4bf92f3577b34da6a3ce929d0e0e4736"}';

  it.each<[string, string, 'close' | 'stall']>([
    [
      'a body cut short of its Content-Length',
      `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 500\r\n\r\n${ALLOWED_PREFIX}`,
      'close',
    ],
    [
      'a body that stalls before its Content-Length',
      `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 500\r\n\r\n${ALLOWED_PREFIX}`,
      'stall',
    ],
    [
      'a chunked body with no terminating chunk',
      `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n${ALLOWED_PREFIX.length.toString(16)}\r\n${ALLOWED_PREFIX}\r\n`,
      'close',
    ],
  ])('a partial response is never allowed: %s', async (_name, response, then) => {
    const writes = [deferred(), deferred()];
    let written = 0;
    const url = await rawRuntime(response, then, () => {
      writes[written]?.resolve();
      written += 1;
    });
    const adaptive = guardServer(url);
    const pending = adaptive.evaluateGuard('job.beforeComplete', completionInput(), {
      context: TENANT_A,
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    });
    if (then === 'stall') {
      // The rest of the body never comes. The warm-up probe gets the stalled response first and
      // gives up at its bound; then the guard call's own response stalls until its 100 ms
      // deadline. Both pass on the manual clock once the partial response is on the wire.
      await writes[0]?.promise;
      deadlines().advance(WARM_UP_TIMEOUT_MS);
      await writes[1]?.promise;
      deadlines().advance(100);
    }
    const decision = await pending;
    expect(decision.allowed).toBe(false);
    expect(decision.outcome).toBe('unavailable');
  });

  it('a stale allowed for another hook call (another traceId) is refused', async () => {
    // A recorded genuine `allowed` from an earlier call, replayed by an on-path attacker for a
    // later call: only the traceId binds response to request, so this holds only while traceIds
    // are fresh per call (the SDK generates them unless the host passes its own).
    const replayed = await fake(() => ({
      body: {
        outcome: 'allowed',
        reasons: [],
        generation: 7,
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      },
    }));
    const decision = await guardServer(replayed.url).evaluateGuard(
      'job.beforeComplete',
      completionInput(),
      { context: TENANT_A },
    );
    expect(decision.allowed).toBe(false);
  });
});

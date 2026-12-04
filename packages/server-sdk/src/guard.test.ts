import { createServer } from 'node:net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import { GuardDeniedError, GuardUnavailableError } from './errors.ts';
import type { GuardDecision } from './errors.ts';
import { createEachformServer } from './server.ts';
import type { EachformServer, GuardHook } from './server.ts';
import { STRICT_TIMING, deadlines, deferred, useRealDeadlines } from './test-clock.ts';
import {
  COMPLETION_INPUT_SCHEMA,
  TENANT_A,
  TEST_KEY_ID,
  TEST_SECRET,
  TEST_SECRET_HEX,
  captureLogger,
  completionInput,
  firstRequest,
  responseMacHeaders,
  startFakeRuntime,
  verifySignature,
} from './testing.ts';
import type {
  CapturingLogger,
  CompletionInput,
  FakeResponse,
  FakeRuntime,
  RecordedRequest,
} from './testing.ts';

interface Envelope {
  hook: string;
  hookVersion: string;
  context: {
    appId: string;
    environment: string;
    tenantId: string;
    actor: unknown;
    traceId: string;
  };
  input: unknown;
}

function envelopeOf(request: RecordedRequest): Envelope {
  const envelope: Envelope = JSON.parse(request.body.toString('utf8'));
  return envelope;
}

/** A valid outcome echoing the request's traceId, with optional overrides. */
function outcome(kind: 'allowed' | 'denied' | 'unavailable', extra: Record<string, unknown> = {}) {
  return (request: RecordedRequest): FakeResponse => {
    const base = { generation: 7, traceId: envelopeOf(request).context.traceId };
    const bodies = {
      allowed: { outcome: 'allowed', reasons: [] },
      denied: {
        outcome: 'denied',
        reasons: [
          {
            feature: 'installation-compliance',
            reasonCode: 'compliance.photos_missing',
            message: 'Add photos',
          },
        ],
      },
      unavailable: {
        outcome: 'unavailable',
        unavailable: { kind: 'trap', feature: 'installation-compliance' },
        reasons: [],
      },
    };
    return { body: { ...bodies[kind], ...base, ...extra } };
  };
}

/** The fields that decide what a caller does with a decision. */
function verdict(decision: GuardDecision): {
  allowed: boolean;
  outcome: string;
  source: string;
  kind?: string;
} {
  return {
    allowed: decision.allowed,
    outcome: decision.outcome,
    source: decision.source,
    ...(decision.outcome === 'unavailable' ? { kind: decision.unavailable.kind } : {}),
  };
}

function unavailable(kind: string, source: 'sdk' | 'runtime' = 'sdk') {
  return { allowed: false, outcome: 'unavailable', source, kind };
}

let runtime: FakeRuntime;
let capture: CapturingLogger;
let eachform: EachformServer;
let guard: GuardHook<CompletionInput>;

function createServerFor(url: string, deadlineMs = 100): EachformServer {
  const server = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    runtime: { url, keyId: TEST_KEY_ID, secret: TEST_SECRET_HEX },
    logger: capture.logger,
  });
  guard = server.hook('job.beforeComplete', {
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
        note: z.string().max(100_000).optional(),
      }),
    }),
    mode: 'guard',
    failurePolicy: 'deny',
    deadlineMs,
  });
  return server;
}

beforeEach(async () => {
  capture = captureLogger();
  runtime = await startFakeRuntime(outcome('allowed'));
  eachform = createServerFor(runtime.url);
  // Warm the path once (TCP connection, JIT, lazily compiled response validators). Deadlines run
  // on the manual test clock (test-setup.ts), so no assertion depends on how fast this machine
  // is; the timeout tests below advance that clock explicitly.
  await eachform.evaluateGuard('job.beforeComplete', completionInput(), { context: TENANT_A });
  runtime.requests.length = 0;
  capture = captureLogger();
  eachform = createServerFor(runtime.url);
});

afterEach(async () => {
  await runtime.close();
});

describe('evaluateGuard: runtime decisions', () => {
  it('returns allowed only for a valid allowed outcome, with a signed canonical envelope', async () => {
    const decision = await eachform.evaluateGuard('job.beforeComplete', completionInput(), {
      context: TENANT_A,
    });
    expect(decision).toMatchObject({
      allowed: true,
      outcome: 'allowed',
      source: 'runtime',
      generation: 7,
    });

    expect(runtime.requests).toHaveLength(1);
    const request = firstRequest(runtime);
    expect(request.method).toBe('POST');
    expect(request.path).toBe('/v1/evaluate-guard');
    expect(request.headers['content-type']).toBe('application/json');
    expect(verifySignature(request, { [TEST_KEY_ID]: TEST_SECRET })).toBe(true);
    expect(verifySignature(request, { [TEST_KEY_ID]: new Uint8Array(32) })).toBe(false);

    const envelope = envelopeOf(request);
    expect(envelope).toMatchObject({
      protocol: 1,
      hook: 'job.beforeComplete',
      hookVersion: '1.0.0',
      context: {
        appId: 'app_fieldservice',
        environment: 'development',
        tenantId: 'tenant-a',
        actor: { id: 'user_1', roles: ['technician'] },
      },
      input: completionInput(),
    });
    expect(envelope.context.traceId).toBe(decision.traceId);
    expect(envelope.context.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('passes through denied outcomes with reasons', async () => {
    runtime.handler = outcome('denied');
    const decision = await guard.evaluate(completionInput(), { context: TENANT_A });
    expect(verdict(decision)).toEqual({ allowed: false, outcome: 'denied', source: 'runtime' });
    expect(decision.reasons).toEqual([
      {
        feature: 'installation-compliance',
        reasonCode: 'compliance.photos_missing',
        message: 'Add photos',
      },
    ]);
  });

  it('passes through runtime unavailable outcomes', async () => {
    runtime.handler = outcome('unavailable');
    const decision = await guard.evaluate(completionInput(), { context: TENANT_A });
    expect(verdict(decision)).toEqual(unavailable('trap', 'runtime'));
    expect(decision.generation).toBe(7);
  });

  it('propagates a caller trace id and replaces invalid ones', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const decision = await guard.evaluate(completionInput(), { context: TENANT_A, traceId });
    expect(decision.traceId).toBe(traceId);
    const fresh = await guard.evaluate(completionInput(), {
      context: TENANT_A,
      traceId: 'not-a-trace',
    });
    expect(fresh.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('uses only tenantId, actor.id and actor.roles from the trusted context', async () => {
    const context = {
      ...TENANT_A,
      actor: { ...TENANT_A.actor, email: 'x@example.com' },
      isAdmin: true,
    };
    await guard.evaluate(completionInput(), { context });
    const envelope = envelopeOf(firstRequest(runtime));
    expect(envelope.context.actor).toEqual({ id: 'user_1', roles: ['technician'] });
    expect(JSON.stringify(envelope)).not.toContain('isAdmin');
  });
});

describe('evaluateGuard: fails closed before sending', () => {
  const job = completionInput().job;
  const evidence = completionInput().evidence;
  it.each<[string, unknown, string]>([
    ['schema-invalid input', { job: { id: 'job_1' }, evidence }, 'invalid_input'],
    ['an extra actor copy', { job, evidence, actor: { id: 'u' } }, 'invalid_input'],
    ['a lone surrogate', { job: { ...job, id: 'job_\ud800' }, evidence }, 'invalid_input'],
    ['a Date', { job: { ...job, status: new Date(0) }, evidence }, 'invalid_input'],
    ['NaN', { job: { ...job, valueCents: Number.NaN }, evidence }, 'invalid_input'],
    ['a non-object', 'complete', 'invalid_input'],
    [
      'an envelope over 64 KiB',
      { job, evidence: { ...evidence, note: 'x'.repeat(70_000) } },
      'input_too_large',
    ],
  ])('rejects %s as %s without calling the runtime', async (_name, input, kind) => {
    const decision = await eachform.evaluateGuard('job.beforeComplete', input, {
      context: TENANT_A,
    });
    expect(verdict(decision)).toEqual(unavailable(kind));
    expect(decision.generation).toBeNull();
    expect(runtime.requests).toHaveLength(0);
  });

  const contexts: [string, TrustedContext][] = JSON.parse(
    JSON.stringify([
      ['a tenant id with a space', { tenantId: 'tenant a', actor: { id: 'u1', roles: [] } }],
      ['an upper-case role', { tenantId: 'tenant-a', actor: { id: 'u1', roles: ['Admin'] } }],
      ['duplicate roles', { tenantId: 'tenant-a', actor: { id: 'u1', roles: ['a', 'a'] } }],
      ['missing roles', { tenantId: 'tenant-a', actor: { id: 'u1' } }],
      ['a numeric tenant id', { tenantId: 42, actor: { id: 'u1', roles: [] } }],
      ['null', null],
    ]),
  );
  it.each(contexts)('rejects a trusted context with %s', async (_name, context) => {
    const decision = await eachform.evaluateGuard('job.beforeComplete', completionInput(), {
      context,
    });
    expect(verdict(decision)).toEqual(unavailable('invalid_input'));
    expect(runtime.requests).toHaveLength(0);
  });

  it('is not_configured for an unregistered hook', async () => {
    const decision = await eachform.evaluateGuard('job.beforeCancel', {}, { context: TENANT_A });
    expect(verdict(decision)).toEqual(unavailable('not_configured'));
  });

  it('is not_configured without a runtime', async () => {
    const offline = createEachformServer({
      appId: 'app_1',
      environment: 'development',
      logger: capture.logger,
    });
    offline.hook('job.beforeComplete', {
      version: '1.0.0',
      description: 'x',
      input: COMPLETION_INPUT_SCHEMA,
      mode: 'guard',
      failurePolicy: 'deny',
      deadlineMs: 100,
    });
    const decision = await offline.evaluateGuard('job.beforeComplete', completionInput(), {
      context: TENANT_A,
    });
    expect(verdict(decision)).toEqual(unavailable('not_configured'));
  });

  it('is cancelled when the caller already aborted', async () => {
    const decision = await guard.evaluate(completionInput(), {
      context: TENANT_A,
      signal: AbortSignal.abort(),
    });
    expect(verdict(decision)).toEqual(unavailable('cancelled'));
    expect(runtime.requests).toHaveLength(0);
  });
});

function duplicateKeys(request: RecordedRequest): FakeResponse {
  const { traceId } = envelopeOf(request).context;
  return {
    body: `{"outcome":"denied","outcome":"allowed","reasons":[],"generation":1,"traceId":"${traceId}"}`,
  };
}

describe('evaluateGuard: fails closed on every runtime failure', () => {
  it.each<[string, (request: RecordedRequest) => FakeResponse, string]>([
    ['HTTP 500', () => ({ status: 500, body: { outcome: 'allowed' } }), 'runtime_rejected'],
    ['HTTP 401 (bad signature)', () => ({ status: 401, body: '' }), 'runtime_rejected'],
    ['HTTP 503 (state unknown)', () => ({ status: 503, body: '' }), 'runtime_rejected'],
    [
      'HTTP 302 redirect',
      () => ({ status: 302, headers: { location: 'http://127.0.0.1:1/' } }),
      'runtime_rejected',
    ],
    ['HTTP 204', () => ({ status: 204 }), 'runtime_rejected'],
    ['bad JSON', () => ({ body: '{"outcome":"allowed",' }), 'invalid_response'],
    ['an empty body', () => ({ body: '' }), 'invalid_response'],
    ['duplicate keys', duplicateKeys, 'invalid_response'],
    [
      'allowed with reasons',
      outcome('allowed', { reasons: [{ feature: 'x' }] }),
      'invalid_response',
    ],
    ['a missing generation', outcome('allowed', { generation: undefined }), 'invalid_response'],
    ['an unknown outcome', outcome('allowed', { outcome: 'ok' }), 'invalid_response'],
    ['a boolean result', () => ({ body: { allowed: true } }), 'invalid_response'],
    [
      'a mismatched traceId',
      outcome('allowed', { traceId: 'ffffffffffffffffffffffffffffffff' }),
      'invalid_response',
    ],
    ['an oversize body', () => ({ body: `{"pad":"${'x'.repeat(70_000)}"}` }), 'invalid_response'],
    ['a destroyed connection', () => ({ destroy: true }), 'runtime_unreachable'],
  ])('maps %s to unavailable/%s', async (_name, reply, kind) => {
    runtime.handler = reply;
    const decision = await guard.evaluate(completionInput(), { context: TENANT_A });
    expect(verdict(decision)).toEqual(unavailable(kind));
    expect(decision.generation).toBeNull();
  });

  it('maps a refused connection to runtime_unreachable', async () => {
    const port = await new Promise<number>((resolve) => {
      const probe = createServer();
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address();
        probe.close(() => resolve(typeof address === 'object' && address ? address.port : 1));
      });
    });
    const offline = createServerFor(`http://127.0.0.1:${port}`);
    const decision = await offline.evaluateGuard('job.beforeComplete', completionInput(), {
      context: TENANT_A,
    });
    expect(verdict(decision)).toEqual(unavailable('runtime_unreachable'));
  });

  /** Holds the runtime's answer (1 s of real time) and resolves `reached` once asked. */
  function slowRuntime(): Promise<void> {
    const reached = deferred();
    runtime.handler = (request) => {
      reached.resolve();
      return { ...outcome('allowed')(request), delayMs: 1000 };
    };
    return reached.promise;
  }

  it('enforces the deadline on a slow runtime', async () => {
    const reached = slowRuntime();
    const decision = guard.evaluate(completionInput(), { context: TENANT_A, deadlineMs: 40 });
    await reached;
    // The deadline is exactly the caller's 40 ms: armed until then, fired at it.
    deadlines().advance(39);
    expect(deadlines().pending).toBe(1);
    deadlines().advance(1);
    expect(verdict(await decision)).toEqual(unavailable('timeout'));
  });

  it('caps a caller deadline at the hook deadline', async () => {
    const strict = createServerFor(runtime.url, 30);
    const reached = slowRuntime();
    const decision = strict.evaluateGuard('job.beforeComplete', completionInput(), {
      context: TENANT_A,
      deadlineMs: 10_000,
    });
    await reached;
    deadlines().advance(29);
    expect(deadlines().pending).toBe(1);
    deadlines().advance(1);
    expect(verdict(await decision)).toEqual(unavailable('timeout'));
  });

  // Latency, not correctness: on a quiet machine the SDK returns soon after its real deadline.
  it.runIf(STRICT_TIMING)(
    '[strict timing] enforces the deadline promptly in real time',
    async () => {
      useRealDeadlines();
      runtime.handler = (request) => ({ ...outcome('allowed')(request), delayMs: 300 });
      const started = Date.now();
      const decision = await guard.evaluate(completionInput(), {
        context: TENANT_A,
        deadlineMs: 40,
      });
      expect(verdict(decision)).toEqual(unavailable('timeout'));
      expect(Date.now() - started).toBeLessThan(250);
    },
  );

  it('is cancelled when the caller aborts mid-flight', async () => {
    runtime.handler = (request) => ({ ...outcome('allowed')(request), delayMs: 200 });
    const decision = await guard.evaluate(completionInput(), {
      context: TENANT_A,
      signal: AbortSignal.timeout(10),
    });
    expect(verdict(decision)).toEqual(unavailable('cancelled'));
  });
});

const KEYS = { [TEST_KEY_ID]: TEST_SECRET };
const ALLOWED = (request: RecordedRequest) => outcome('allowed')(request).body;
const bytes = (body: unknown) => Buffer.from(JSON.stringify(body), 'utf8');

describe('evaluateGuard: authenticates the runtime’s answer', () => {
  it.each<[string, (request: RecordedRequest) => FakeResponse]>([
    ['no MAC', (request) => ({ ...outcome('allowed')(request), sign: false })],
    [
      'the MAC of a denial on an allowed body',
      (request) => ({
        body: ALLOWED(request),
        headers: responseMacHeaders(request, KEYS, 200, bytes(outcome('denied')(request).body)),
      }),
    ],
    [
      'the MAC of a 503 on a 200',
      (request) => ({
        body: ALLOWED(request),
        headers: responseMacHeaders(request, KEYS, 503, bytes(ALLOWED(request))),
      }),
    ],
    [
      'a MAC for another key id',
      (request) => ({
        ...outcome('allowed')(request),
        headers: { 'x-adaptive-key-id': 'other-key' },
      }),
    ],
    [
      'a malformed MAC',
      (request) => ({
        ...outcome('allowed')(request),
        headers: { 'x-adaptive-response-signature': `v1=${'0'.repeat(64)}` },
      }),
    ],
    [
      'a MAC without the v1= prefix',
      (request) => {
        const mac = responseMacHeaders(request, KEYS, 200, bytes(ALLOWED(request)));
        const signature = mac['x-adaptive-response-signature'] ?? '';
        return {
          body: ALLOWED(request),
          headers: { ...mac, 'x-adaptive-response-signature': signature.slice(3) },
        };
      },
    ],
  ])('maps a 200 with %s to unavailable/unauthenticated_response', async (_name, reply) => {
    runtime.handler = reply;
    const decision = await guard.evaluate(completionInput(), { context: TENANT_A });
    expect(verdict(decision)).toEqual(unavailable('unauthenticated_response'));
    expect(capture.events.at(-1)).toMatchObject({
      level: 'error',
      event: 'eachform.guard.unavailable',
      fields: { kind: 'unauthenticated_response' },
    });
  });

  it('refuses a genuine allowed recorded for an earlier request', async () => {
    let recorded: FakeResponse | undefined;
    runtime.handler = (request) => {
      const body = ALLOWED(request);
      recorded ??= { body, headers: responseMacHeaders(request, KEYS, 200, bytes(body)) };
      // Same traceId as the replayed body, so only the MAC tells the two requests apart.
      return recorded;
    };
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const first = await guard.evaluate(completionInput(), { context: TENANT_A, traceId });
    expect(first.allowed).toBe(true);
    const second = await guard.evaluate(completionInput(), { context: TENANT_A, traceId });
    expect(verdict(second)).toEqual(unavailable('unauthenticated_response'));
  });

  it('verifies the MAC over the exact body bytes received', async () => {
    runtime.handler = (request) => {
      const body = JSON.stringify(ALLOWED(request));
      const mac = responseMacHeaders(request, KEYS, 200, Buffer.from(body, 'utf8'));
      return { body, sign: false, headers: mac };
    };
    expect((await guard.evaluate(completionInput(), { context: TENANT_A })).allowed).toBe(true);
    runtime.handler = (request) => {
      const body = JSON.stringify(ALLOWED(request));
      const mac = responseMacHeaders(request, KEYS, 200, Buffer.from(body, 'utf8'));
      return { body: `${body}\n`, sign: false, headers: mac };
    };
    const decision = await guard.evaluate(completionInput(), { context: TENANT_A });
    expect(verdict(decision)).toEqual(unavailable('unauthenticated_response'));
  });

  it('fails closed on an authenticated error status and logs its code', async () => {
    runtime.handler = () => ({ status: 503, body: { error: 'installation_state_unknown' } });
    const decision = await guard.evaluate(completionInput(), { context: TENANT_A });
    expect(verdict(decision)).toEqual(unavailable('runtime_rejected'));
    expect(decision.source === 'sdk' && decision.detail).toBe(
      'HTTP 503 (authenticated: installation_state_unknown)',
    );
    runtime.handler = () => ({ status: 503, body: { error: 'forged' }, sign: false });
    const forged = await guard.evaluate(completionInput(), { context: TENANT_A });
    expect(forged.source === 'sdk' && forged.detail).toBe('HTTP 503 (not authenticated)');
  });
});

describe('assertAllowed', () => {
  it('returns the allowed decision', async () => {
    await expect(
      guard.assertAllowed(completionInput(), { context: TENANT_A }),
    ).resolves.toMatchObject({ allowed: true });
  });

  it('throws GuardDeniedError with reasons', async () => {
    runtime.handler = outcome('denied');
    const error: unknown = await eachform
      .assertAllowed('job.beforeComplete', completionInput(), { context: TENANT_A })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GuardDeniedError);
    expect(error).toMatchObject({
      hook: 'job.beforeComplete',
      reasons: [expect.objectContaining({ reasonCode: 'compliance.photos_missing' })],
      traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  });

  it('throws GuardUnavailableError for SDK failures', async () => {
    runtime.handler = () => ({ status: 500 });
    const error: unknown = await guard
      .assertAllowed(completionInput(), { context: TENANT_A })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GuardUnavailableError);
    expect(error).toMatchObject({ kind: 'runtime_rejected' });
  });

  it('throws GuardUnavailableError for runtime unavailable outcomes', async () => {
    runtime.handler = outcome('unavailable');
    const error: unknown = await guard
      .assertAllowed(completionInput(), { context: TENANT_A })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GuardUnavailableError);
    expect(error).toMatchObject({ kind: 'trap' });
  });
});

describe('logging', () => {
  it('logs IDs and kinds but never secrets, signatures or payloads', async () => {
    const input = completionInput();
    input.job.id = 'job_SENSITIVE_9431';
    runtime.handler = outcome('denied');
    await guard.evaluate(input, { context: TENANT_A });
    runtime.handler = () => ({ status: 500, body: 'RAW_RUNTIME_ERROR' });
    await guard.evaluate(input, { context: TENANT_A });
    await guard.evaluate(
      { ...input, job: { ...input.job, valueCents: -1 } },
      { context: TENANT_A },
    );

    const guardEvents = capture.events.filter((event) => event.event.startsWith('eachform.guard.'));
    expect(guardEvents.map((event) => event.event)).toEqual([
      'eachform.guard.denied',
      'eachform.guard.unavailable',
      'eachform.guard.unavailable',
    ]);
    expect(guardEvents[1]?.fields).toMatchObject({
      kind: 'runtime_rejected',
      detail: 'HTTP 500 (authenticated)',
    });
    const text = capture.text();
    for (const leak of [
      TEST_SECRET_HEX,
      'v1=',
      'job_SENSITIVE_9431',
      'RAW_RUNTIME_ERROR',
      'Add photos',
      'tenant-a',
      'user_1',
    ]) {
      expect(text).not.toContain(leak);
    }
  });

  it('a throwing logger does not change the decision', async () => {
    const broken = createEachformServer({
      appId: 'app_1',
      environment: 'development',
      runtime: { url: runtime.url, keyId: TEST_KEY_ID, secret: TEST_SECRET_HEX },
      logger: {
        warn: () => {
          throw new Error('logger down');
        },
        error: () => {
          throw new Error('logger down');
        },
      },
    });
    broken.hook('job.beforeComplete', {
      version: '1.0.0',
      description: 'x',
      input: COMPLETION_INPUT_SCHEMA,
      mode: 'guard',
      failurePolicy: 'deny',
      deadlineMs: 100,
    });
    runtime.handler = () => ({ status: 500 });
    const decision = await broken.evaluateGuard('job.beforeComplete', completionInput(), {
      context: TENANT_A,
    });
    expect(verdict(decision)).toEqual(unavailable('runtime_rejected'));
  });
});

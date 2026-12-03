// F1 (docs/phase1/integration-report.md): a fresh process's first guard call must not fail
// closed because Node loads its HTTP client lazily and the first connection is slow. The SDK
// warms the connection at construction, and a guard that arrives while that runs waits for it
// (bounded) before its own deadline starts.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { startFakeRuntime as startSigningFake } from './fake-runtime.ts';
import { WARM_UP_TIMEOUT_MS } from './runtime-client.ts';
import { createAdaptiveServer } from './server.ts';
import type { AdaptiveServer, GuardHook } from './server.ts';
import {
  COMPLETION_INPUT_SCHEMA,
  TENANT_A,
  TEST_KEY_ID,
  TEST_SECRET_HEX,
  captureLogger,
  completionInput,
  startFakeRuntime,
} from './testing.ts';
import type { CapturingLogger, FakeHandler, FakeRuntime } from './testing.ts';

const run = promisify(execFile);
const COLD_START = fileURLToPath(new URL('test-cold-start.ts', import.meta.url));

const allowed: FakeHandler = (request) => {
  const envelope: { context: { traceId: string } } = JSON.parse(request.body.toString('utf8'));
  return {
    body: { outcome: 'allowed', reasons: [], generation: 1, traceId: envelope.context.traceId },
  };
};

let runtime: FakeRuntime | undefined;

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
});

function serverFor(
  url: string,
  capture: CapturingLogger,
  warmUp?: boolean,
): { adaptive: AdaptiveServer; guard: GuardHook<unknown> } {
  const adaptive = createAdaptiveServer({
    appId: 'app_1',
    environment: 'development',
    runtime: {
      url,
      keyId: TEST_KEY_ID,
      secret: TEST_SECRET_HEX,
      ...(warmUp === undefined ? {} : { warmUp }),
    },
    logger: capture.logger,
  });
  const guard = adaptive.hook('job.beforeComplete', {
    version: '1.0.0',
    description: 'Warm-up test hook.',
    input: COMPLETION_INPUT_SCHEMA,
    mode: 'guard',
    failurePolicy: 'deny',
    deadlineMs: 100,
  });
  return { adaptive, guard };
}

describe('connection warm-up', () => {
  it('opens one unsigned health probe at construction and nothing with warmUp: false', async () => {
    runtime = await startFakeRuntime(allowed);
    const capture = captureLogger();
    const { guard } = serverFor(runtime.url, capture);
    await guard.evaluate(completionInput(), { context: TENANT_A });
    expect(runtime.healthProbes).toBe(1);
    expect(capture.events.map((event) => event.event)).toContain('adaptive.runtime.connected');

    const quiet = await startFakeRuntime(allowed);
    serverFor(quiet.url, captureLogger(), false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(quiet.healthProbes).toBe(0);
    await quiet.close();
  });

  it('never throws at construction and logs a runtime that is not there', async () => {
    runtime = await startFakeRuntime(allowed);
    const url = runtime.url;
    await runtime.close();
    runtime = undefined;
    const capture = captureLogger();
    const { guard } = serverFor(url, capture);
    const decision = await guard.evaluate(completionInput(), { context: TENANT_A });
    expect(decision).toMatchObject({
      allowed: false,
      unavailable: { kind: 'runtime_unreachable' },
    });
    expect(
      capture.events.find((e) => e.event === 'adaptive.runtime.unreachable_at_startup'),
    ).toMatchObject({ level: 'warn' });
  });

  it("starts the guard's deadline after a slow first connection, not before", async () => {
    // The warm-up probe takes longer than the whole hook budget (a cold client, a slow first
    // connection through a container port); the guard right behind it still gets its 100 ms.
    runtime = await startFakeRuntime(
      (request) =>
        request.path === '/v1/health' ? { status: 404, delayMs: 150 } : allowed(request),
      { health: 'handler' },
    );
    const capture = captureLogger();
    const { guard } = serverFor(runtime.url, capture);
    const decision = await guard.evaluate(completionInput(), { context: TENANT_A });
    expect(decision.allowed).toBe(true);
    const logged = capture.events.find((event) => event.event === 'adaptive.guard.allowed');
    expect(logged?.fields['durationMs']).toBeLessThan(100);
  });

  it('waits for a hung warm-up at most WARM_UP_TIMEOUT_MS, then evaluates normally', async () => {
    runtime = await startFakeRuntime(
      (request) =>
        request.path === '/v1/health' ? { status: 404, delayMs: 10_000 } : allowed(request),
      { health: 'handler' },
    );
    const { guard } = serverFor(runtime.url, captureLogger());
    const started = Date.now();
    const decision = await guard.evaluate(completionInput(), { context: TENANT_A });
    const elapsed = Date.now() - started;
    expect(decision.allowed).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(WARM_UP_TIMEOUT_MS - 50);
    expect(elapsed).toBeLessThan(WARM_UP_TIMEOUT_MS + 1000);
  });

  it('a caller that aborts while the warm-up runs gets cancelled without waiting it out', async () => {
    runtime = await startFakeRuntime(
      (request) =>
        request.path === '/v1/health' ? { status: 404, delayMs: 10_000 } : allowed(request),
      { health: 'handler' },
    );
    const { guard } = serverFor(runtime.url, captureLogger());
    const started = Date.now();
    const decision = await guard.evaluate(completionInput(), {
      context: TENANT_A,
      signal: AbortSignal.timeout(20),
    });
    expect(decision).toMatchObject({ allowed: false, unavailable: { kind: 'cancelled' } });
    expect(Date.now() - started).toBeLessThan(WARM_UP_TIMEOUT_MS);
  });
});

describe('a fresh process', () => {
  it('gets an allowed decision for its very first guard call, within the 100 ms budget', async () => {
    // A separate Node process: nothing in it has loaded an HTTP client or connected yet. The
    // runtime is the signing fake, so the decision is allowed only with a valid response MAC
    // received before the deadline.
    const fake = await startSigningFake({ secret: TEST_SECRET_HEX, keyId: TEST_KEY_ID });
    try {
      const results = [];
      for (let i = 0; i < 3; i += 1) {
        // oxlint-disable-next-line no-await-in-loop -- one fresh process at a time
        const { stdout } = await run(
          process.execPath,
          ['--conditions=@adaptive/source', COLD_START, fake.url, TEST_KEY_ID, TEST_SECRET_HEX],
          { timeout: 30_000 },
        );
        const result: { outcome: string; kind: string | null } = JSON.parse(stdout.trim());
        results.push(result);
      }
      for (const result of results)
        expect(result).toMatchObject({ outcome: 'allowed', kind: null });
      // Each child warmed up once and made exactly one guard call.
      expect(fake.calls).toHaveLength(3);
      expect(fake.requests.filter((r) => r.path === '/v1/health')).toHaveLength(3);
    } finally {
      await fake.close();
    }
  });
});

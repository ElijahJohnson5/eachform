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
import { createEachformServer } from './server.ts';
import type { EachformServer, GuardHook } from './server.ts';
import { STRICT_TIMING, deadlines, deferred } from './test-clock.ts';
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
): { eachform: EachformServer; guard: GuardHook<unknown> } {
  const eachform = createEachformServer({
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
  const guard = eachform.hook('job.beforeComplete', {
    version: '1.0.0',
    description: 'Warm-up test hook.',
    input: COMPLETION_INPUT_SCHEMA,
    mode: 'guard',
    failurePolicy: 'deny',
    deadlineMs: 100,
  });
  return { eachform, guard };
}

/**
 * Starts a fake runtime whose health answer (the warm-up probe) waits for `answer`; `reached`
 * resolves once the probe arrived.
 */
async function slowHealth(
  answer: Promise<void>,
): Promise<{ fake: FakeRuntime; reached: Promise<void> }> {
  const reached = deferred();
  const fake = await startFakeRuntime(
    async (request) => {
      if (request.path !== '/v1/health') return allowed(request);
      reached.resolve();
      await answer;
      return { status: 404 };
    },
    { health: 'handler' },
  );
  runtime = fake;
  return { fake, reached: reached.promise };
}

/**
 * The first guard call of three fresh Node processes against the signing fake (allowed only with
 * a valid response MAC received before the deadline): their decisions and the request paths the
 * fake saw. With `clock: 'manual'` the children measure the deadline on a clock that never moves,
 * so a slow machine cannot fail it.
 */
async function firstCalls(
  clock: 'manual' | 'real',
): Promise<{ results: unknown[]; calls: number; paths: string[] }> {
  const fake = await startSigningFake({ secret: TEST_SECRET_HEX, keyId: TEST_KEY_ID });
  try {
    const results = [];
    for (let i = 0; i < 3; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one fresh process at a time
      const { stdout } = await run(
        process.execPath,
        ['--conditions=@eachform/source', COLD_START, fake.url, TEST_KEY_ID, TEST_SECRET_HEX],
        {
          timeout: 30_000,
          env: { ...process.env, EACHFORM_TEST_MANUAL_DEADLINES: clock === 'manual' ? '1' : '' },
        },
      );
      const result: unknown = JSON.parse(stdout.trim());
      results.push(result);
    }
    return { results, calls: fake.calls.length, paths: fake.requests.map((r) => r.path) };
  } finally {
    await fake.close();
  }
}

/** What three children that each warmed up once, then made one guard call, leave behind. */
const WARMED_UP_FIRST_CALLS = {
  results: Array.from({ length: 3 }, () => ({ outcome: 'allowed', kind: null })),
  calls: 3,
  // The probe always comes first, without the caller asking for it.
  paths: Array.from({ length: 3 }, () => ['/v1/health', '/v1/evaluate-guard']).flat(),
};

describe('connection warm-up', () => {
  it('opens one unsigned health probe at construction and nothing with warmUp: false', async () => {
    runtime = await startFakeRuntime(allowed);
    const capture = captureLogger();
    const { guard } = serverFor(runtime.url, capture);
    await guard.evaluate(completionInput(), { context: TENANT_A });
    expect(runtime.healthProbes).toBe(1);
    expect(capture.events.map((event) => event.event)).toContain('eachform.runtime.connected');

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
      capture.events.find((e) => e.event === 'eachform.runtime.unreachable_at_startup'),
    ).toMatchObject({ level: 'warn' });
  });

  it("starts the guard's deadline after a slow first connection, not before", async () => {
    // The warm-up probe takes longer than the whole hook budget (a cold client, a slow first
    // connection through a container port); the guard right behind it still gets its 100 ms.
    // Time is the manual clock: 150 ms pass while the probe is held, then it answers.
    const answer = deferred();
    const { fake, reached } = await slowHealth(answer.promise);
    const capture = captureLogger();
    const { guard } = serverFor(fake.url, capture);
    const pending = guard.evaluate(completionInput(), { context: TENANT_A });
    await reached;
    deadlines().advance(150);
    answer.resolve();
    const decision = await pending;
    expect(decision.allowed).toBe(true);
    const logged = capture.events.find((event) => event.event === 'eachform.guard.allowed');
    expect(logged?.fields['durationMs']).toBeLessThan(100);
  });

  it('waits for a hung warm-up at most WARM_UP_TIMEOUT_MS, then evaluates normally', async () => {
    const never = deferred();
    const { fake, reached } = await slowHealth(never.promise);
    const { guard } = serverFor(fake.url, captureLogger());
    let settled = false;
    const pending = guard.evaluate(completionInput(), { context: TENANT_A }).finally(() => {
      settled = true;
    });
    await reached;
    // Up to the bound the guard keeps waiting (nothing reaches the runtime)...
    deadlines().advance(WARM_UP_TIMEOUT_MS - 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(fake.requests.map((request) => request.path)).toEqual(['/v1/health']);
    // ...and at the bound it stops waiting and evaluates with its own full budget.
    deadlines().advance(1);
    expect((await pending).allowed).toBe(true);
    never.resolve();
  });

  it('a caller that aborts while the warm-up runs gets cancelled without waiting it out', async () => {
    const never = deferred();
    const { fake, reached } = await slowHealth(never.promise);
    const { guard } = serverFor(fake.url, captureLogger());
    const abort = new AbortController();
    const pending = guard.evaluate(completionInput(), { context: TENANT_A, signal: abort.signal });
    await reached;
    abort.abort();
    expect(await pending).toMatchObject({ allowed: false, unavailable: { kind: 'cancelled' } });
    // The warm-up is still running: its bound has not passed (no time has).
    expect(deadlines().pending).toBe(1);
    never.resolve();
  });
});

describe('a fresh process', () => {
  it('gets an allowed decision for its very first guard call, warming up first', async () => {
    // A separate Node process: nothing in it has loaded an HTTP client or connected yet.
    // That the deadline starts after the warm-up is covered in-process above (manual clock).
    expect(await firstCalls('manual')).toMatchObject(WARMED_UP_FIRST_CALLS);
  });

  // Latency: on a quiet machine the very first call fits the real 100 ms budget.
  it.runIf(STRICT_TIMING)(
    '[strict timing] gets an allowed decision for its very first guard call, within the 100 ms budget',
    async () => {
      expect(await firstCalls('real')).toMatchObject(WARMED_UP_FIRST_CALLS);
    },
  );
});

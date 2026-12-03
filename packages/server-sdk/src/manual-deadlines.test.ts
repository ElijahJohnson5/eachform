/**
 * `useManualDeadlines()` from `@adaptive/server/testing`: a host test drives the SDK's guard
 * deadline with the clock the testing entry point returns, through the public entry points only.
 */

import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import type { FakeRuntime } from './fake-runtime.ts';
import { startFakeRuntime, useManualDeadlines, useRealDeadlines } from './fake-runtime.ts';
import { createAdaptiveServer } from './index.ts';
import { NOT_HUNG_MS } from './test-clock.ts';
import { COMPLETION_INPUT_SCHEMA, completionInput } from './testing.ts';

const HOOK = 'job.beforeComplete';
const TENANT = { tenantId: 'tenant-a', actor: { id: 'user_1', roles: ['technician'] } };

let runtime: FakeRuntime;
beforeAll(async () => {
  runtime = await startFakeRuntime();
});
afterAll(() => runtime.close());

it('expires a guard deadline when the host test advances the manual clock', async () => {
  const clock = useManualDeadlines();
  const adaptive = createAdaptiveServer({
    appId: 'fieldservice',
    environment: 'development',
    runtime: { ...runtime.config, warmUp: false },
  });
  adaptive.hook(HOOK, {
    version: '1.0.0',
    description: 'Manual deadline test hook.',
    input: COMPLETION_INPUT_SCHEMA,
    mode: 'guard',
    failurePolicy: 'deny',
    deadlineMs: 100,
  });
  runtime.outage = 'timeout';
  try {
    const decision = adaptive.evaluateGuard(HOOK, completionInput(), { context: TENANT });
    await vi.waitUntil(() => runtime.requests.length > 0, { timeout: NOT_HUNG_MS });
    // Armed until exactly the hook's 100 ms, fired at it.
    clock.advance(99);
    expect(clock.pending).toBe(1);
    clock.advance(1);
    expect(await decision).toMatchObject({ allowed: false, unavailable: { kind: 'timeout' } });
  } finally {
    adaptive.close();
    useRealDeadlines();
  }
});

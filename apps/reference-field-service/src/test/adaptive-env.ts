// Vitest setup file: points the app's Adaptive integration at a fake runtime before any test
// module imports src/server/adaptive.ts. Every guard allows unless a test sets `decide`.
import { beforeEach } from 'vitest';

import { startFakeRuntime } from './fake-runtime.ts';

export const fakeRuntime = await startFakeRuntime();

process.env['ADAPTIVE_RUNTIME_URL'] = fakeRuntime.url;
process.env['ADAPTIVE_RUNTIME_KEY_ID'] = fakeRuntime.keyId;
process.env['ADAPTIVE_RUNTIME_SECRET'] = fakeRuntime.secret;

// Warm the runtime client like the app does at startup (instrumentation.ts): a process's first
// HTTP request can exceed the 100 ms guard budget while Node loads its HTTP client, which would
// make the first guarded completion in each test file fail closed. The fake runtime answers the
// unsigned health probe with 401; that's enough to warm the client.
const { adaptive } = await import('../server/adaptive.ts');
await adaptive.runtimeHealth();

beforeEach(() => {
  fakeRuntime.decide = () => ({ outcome: 'allowed' });
  fakeRuntime.calls.length = 0;
});

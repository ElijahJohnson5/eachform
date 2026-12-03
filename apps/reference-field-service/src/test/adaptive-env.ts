// Vitest setup file: points the app's Adaptive integration at a fake runtime before any test
// module imports src/server/adaptive.ts. Every guard allows unless a test sets `decide`.
import { beforeEach } from 'vitest';

import { startFakeRuntime } from './fake-runtime.ts';

export const fakeRuntime = await startFakeRuntime();

process.env['ADAPTIVE_RUNTIME_URL'] = fakeRuntime.url;
process.env['ADAPTIVE_RUNTIME_KEY_ID'] = fakeRuntime.keyId;
process.env['ADAPTIVE_RUNTIME_SECRET'] = fakeRuntime.secret;

beforeEach(() => {
  fakeRuntime.decide = () => ({ outcome: 'allowed' });
  fakeRuntime.calls.length = 0;
});

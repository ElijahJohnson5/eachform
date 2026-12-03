// Vitest setup file: points the app's Adaptive integration at the SDK's signing fake runtime
// before any test module imports src/server/adaptive.ts. Every guard allows unless a test sets
// `decide`.
import { startFakeRuntime } from '@adaptive/server/testing';
import { beforeEach } from 'vitest';

export const fakeRuntime = await startFakeRuntime();

process.env['ADAPTIVE_RUNTIME_URL'] = fakeRuntime.url;
process.env['ADAPTIVE_RUNTIME_KEY_ID'] = fakeRuntime.keyId;
process.env['ADAPTIVE_RUNTIME_SECRET'] = fakeRuntime.secret;

beforeEach(() => fakeRuntime.reset());

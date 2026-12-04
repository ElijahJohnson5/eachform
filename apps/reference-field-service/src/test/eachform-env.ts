// Vitest setup file: points the app's Eachform integration at the SDK's signing fake runtime
// before any test module imports src/server/eachform.ts. Every guard allows unless a test sets
// `decide`.
import { startFakeRuntime } from '@eachform/server/testing';
import { beforeEach } from 'vitest';

export const fakeRuntime = await startFakeRuntime();

process.env['EACHFORM_RUNTIME_URL'] = fakeRuntime.url;
process.env['EACHFORM_RUNTIME_KEY_ID'] = fakeRuntime.keyId;
process.env['EACHFORM_RUNTIME_SECRET'] = fakeRuntime.secret;

beforeEach(() => fakeRuntime.reset());

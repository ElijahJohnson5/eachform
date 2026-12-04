// Vitest setup file: points the app's Eachform integration at the SDK's signing fake runtime
// before any test module imports src/server/eachform.ts. Every guard allows unless a test sets
// `decide`. Two more fakes with the same key form the guard fleet (EACHFORM_GUARD_FLEET, ADR-0021),
// used only by organizations a test enrolls in fleet enforcement.
import { startFakeRuntime } from '@eachform/server/testing';
import { beforeEach } from 'vitest';

export const fakeRuntime = await startFakeRuntime();

const member = () =>
  startFakeRuntime({ secret: fakeRuntime.secret, appId: 'fieldservice', generation: 1 });
/** The guard fleet: members `a` and `b`. */
export const fleet = { a: await member(), b: await member() } as const;

process.env['EACHFORM_RUNTIME_URL'] = fakeRuntime.url;
process.env['EACHFORM_RUNTIME_KEY_ID'] = fakeRuntime.keyId;
process.env['EACHFORM_RUNTIME_SECRET'] = fakeRuntime.secret;
process.env['EACHFORM_GUARD_FLEET'] = `a=${fleet.a.url},b=${fleet.b.url}`;

beforeEach(() => {
  fakeRuntime.reset();
  fleet.a.reset();
  fleet.b.reset();
});

// Guard fleets (ADR-0021): routing to a named member, its evaluation receipt, its readiness
// attestation and the host-side checks, against two fake runtimes that attest like the runtime.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { guardSetDigest } from './attestation.ts';
import { GuardUnavailableError } from './errors.ts';
import { decisions, startFakeRuntime } from './fake-runtime.ts';
import type { FakeRuntime } from './fake-runtime.ts';
import {
  GuardFenceError,
  checkReadiness,
  checkReceipt,
  newChallenge,
} from './guard-enforcement.ts';
import type { ReadinessScope, ReceiptScope } from './guard-enforcement.ts';
import { guardFleetFromEnv } from './guard-fleet.ts';
import { createEachformServer } from './server.ts';
import type { EachformServer } from './server.ts';
import { COMPLETION_INPUT_SCHEMA, TENANT_A, captureLogger, completionInput } from './testing.ts';

const HOOK = 'job.beforeComplete';
const GUARDS = [{ feature: 'installation-compliance', artifact: `sha256:${'ab'.repeat(32)}` }];
const GUARD_SET = guardSetDigest(GUARDS);

let a: FakeRuntime;
let b: FakeRuntime;
let eachform: EachformServer;

beforeEach(async () => {
  const secret = 'cd'.repeat(32);
  a = await startFakeRuntime({ secret, appId: 'app_1', generation: 5 });
  b = await startFakeRuntime({ secret, appId: 'app_1', generation: 5 });
  for (const runtime of [a, b]) runtime.attestation.guards = () => GUARDS;
  eachform = createEachformServer({
    appId: 'app_1',
    environment: 'development',
    logger: captureLogger().logger,
    guardFleet: { a: a.config, b: b.config },
  });
  eachform.hook(HOOK, {
    version: '1.0.0',
    description: 'Fleet test hook.',
    input: COMPLETION_INPUT_SCHEMA,
    mode: 'guard',
    failurePolicy: 'deny',
    deadlineMs: 100,
  });
});

afterEach(async () => {
  await Promise.all([a.close(), b.close()]);
});

function scope(): Omit<ReceiptScope, 'requestSha256' | 'traceId' | 'instance' | 'boot'> {
  return {
    appId: 'app_1',
    environment: 'development',
    tenant: TENANT_A.tenantId,
    hook: HOOK,
    guardSet: GUARD_SET,
    minGeneration: 5,
    nowMs: Date.now(),
    maxAgeMs: 30_000,
  };
}

async function ready(member: string, challenge = newChallenge()) {
  const result = await eachform.attestGuardReadiness(member, {
    tenant: TENANT_A.tenantId,
    hook: HOOK,
    challenge,
  });
  return { result, challenge };
}

describe('guard fleet', () => {
  it('lists members and evaluates on the named member with a receipt', async () => {
    expect(eachform.guardFleetMembers()).toEqual(['a', 'b']);
    const decision = await eachform.evaluateGuard(HOOK, completionInput(), {
      context: TENANT_A,
      member: 'b',
    });
    expect([a.calls.length, b.calls.length]).toEqual([0, 1]);
    expect(decision.allowed).toBe(true);
    if (decision.source !== 'runtime' || !decision.allowed) throw new Error('not allowed');
    const receipt = decision.receipt;
    if (!receipt) throw new Error('no receipt');
    expect(receipt.member).toBe('b');
    const claims = eachform.openGuardAttestation('b', receipt.token);
    if (!claims) throw new Error('receipt does not verify');
    const expected: ReceiptScope = {
      ...scope(),
      requestSha256: receipt.requestSha256,
      traceId: decision.traceId,
      instance: b.attestation.instance,
      boot: b.attestation.boot,
    };
    expect(checkReceipt(claims, expected)).toBeUndefined();
    // Bound to the request, the instance's boot, the guard set and the generation floor.
    expect(checkReceipt(claims, { ...expected, traceId: 'f'.repeat(32) })).toBe(
      'the receipt is for another request',
    );
    expect(checkReceipt(claims, { ...expected, boot: a.attestation.boot })).toBe(
      'the member restarted or is another instance since it attested readiness',
    );
    expect(checkReceipt(claims, { ...expected, guardSet: guardSetDigest([]) })).toMatch(
      /^guard set sha256:[0-9a-f]{64} is not the required sha256:/,
    );
    expect(checkReceipt(claims, { ...expected, minGeneration: 6 })).toBe(
      'generation 5 is older than the required 6',
    );
    expect(checkReceipt(claims, { ...expected, nowMs: Date.now() + 60_000 })).toMatch(
      /^attestation is \d+ s old \(max 30 s\)$/,
    );
    // Another member's key would not matter (same key), but a tampered token does.
    // Flip the last character to a different one: replacing it with a fixed '0' left the token
    // unchanged (and valid) whenever it already ended in '0'.
    const last = receipt.token.slice(-1) === '0' ? '1' : '0';
    expect(
      eachform.openGuardAttestation('b', `${receipt.token.slice(0, -1)}${last}`),
    ).toBeUndefined();
    expect(eachform.openGuardAttestation('nope', receipt.token)).toBeUndefined();
  });

  it('carries no receipt for a denial, and fails closed for an unknown or unreachable member', async () => {
    a.decide = () => decisions.denied('Add photos');
    const denied = await eachform.evaluateGuard(HOOK, completionInput(), {
      context: TENANT_A,
      member: 'a',
    });
    expect(denied.outcome).toBe('denied');
    expect('receipt' in denied).toBe(false);
    const unknown = await eachform.evaluateGuard(HOOK, completionInput(), {
      context: TENANT_A,
      member: 'c',
    });
    expect(unknown.outcome).toBe('unavailable');
    if (unknown.source !== 'sdk') throw new Error('expected an SDK decision');
    expect(unknown.detail).toBe('guard fleet member c is not configured');
    b.outage = 'unreachable';
    const down = await eachform.evaluateGuard(HOOK, completionInput(), {
      context: TENANT_A,
      member: 'b',
    });
    expect(down.outcome).toBe('unavailable');
  });

  it('attests readiness and checks it against the host scope', async () => {
    const { result, challenge } = await ready('a');
    if (!result.ok) throw new Error(result.detail);
    const expected: ReadinessScope = { ...scope(), challenge, minLeaseMs: 60_000 };
    expect(checkReadiness(result.claims, expected)).toBeUndefined();
    expect(result.claims['instance']).toBe(a.attestation.instance);
    expect(result.claims['guards']).toEqual(GUARDS);
    expect(checkReadiness(result.claims, { ...expected, challenge: newChallenge() })).toBe(
      'readiness is for another challenge',
    );
    expect(checkReadiness(result.claims, { ...expected, minLeaseMs: 7_200_000 })).toMatch(
      /^the lease ends in \d+ s \(min 7200 s\)$/,
    );

    a.attestation.killSwitchDeny = true;
    const denied = await ready('a');
    if (!denied.result.ok) throw new Error(denied.result.detail);
    expect(checkReadiness(denied.result.claims, { ...expected, challenge: denied.challenge })).toBe(
      'the kill switch denies the hook on this member',
    );

    b.health = { state: 'expired' };
    const expired = await ready('b');
    expect(expired.result).toEqual({
      ok: false,
      detail: 'HTTP 503 (authenticated: snapshot_expired)',
      runtimeError: 'snapshot_expired',
    });
    // A runtime answering under another key cannot attest.
    b.health = {};
    b.impostor = true;
    expect((await ready('b')).result.ok).toBe(false);
  });

  it('reads the fleet from the environment', () => {
    const env = {
      EACHFORM_GUARD_FLEET: 'a=http://127.0.0.1:7171, b=http://127.0.0.1:7172',
      EACHFORM_RUNTIME_KEY_ID: 'k1',
      EACHFORM_RUNTIME_SECRET: 'ab'.repeat(32),
    };
    expect(guardFleetFromEnv(env)).toEqual({
      a: { url: 'http://127.0.0.1:7171', keyId: 'k1', secret: 'ab'.repeat(32) },
      b: { url: 'http://127.0.0.1:7172', keyId: 'k1', secret: 'ab'.repeat(32) },
    });
    expect(guardFleetFromEnv({})).toBeUndefined();
    expect(() => guardFleetFromEnv({ ...env, EACHFORM_GUARD_FLEET: 'a=x,a=y' })).toThrow(
      /distinct name=url pairs/,
    );
    expect(() => guardFleetFromEnv({ EACHFORM_GUARD_FLEET: 'a=http://127.0.0.1:1' })).toThrow(
      /needs EACHFORM_RUNTIME_KEY_ID/,
    );
    expect(() =>
      createEachformServer({
        appId: 'app_1',
        environment: 'development',
        guardFleet: { 'Bad Name': a.config },
      }),
    ).toThrow(/guardFleet member names/);
  });

  it('GuardFenceError is a 503 with the host detail and the fenced kind', () => {
    const error = new GuardFenceError(
      HOOK,
      'a'.repeat(32),
      'Completion rules are being updated.',
      'state staging',
    );
    expect(error).toBeInstanceOf(GuardUnavailableError);
    expect(error.status).toBe(503);
    expect(error.detail).toBe('Completion rules are being updated.');
    expect(error.kind).toBe('enforcement_fenced');
    expect(error.toProblemDetails().detail).toBe('Completion rules are being updated.');
  });
});

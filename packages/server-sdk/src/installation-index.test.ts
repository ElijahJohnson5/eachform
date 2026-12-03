// The signed installation index and the runtime-outage bypass (ADR-0008, "Runtime outage and
// tenants without guards"). Every check uses the public API: createAdaptiveServer with
// `installationIndex`, and the public fake runtime with indexes signed by test SLH-DSA keys.
// Times come from an injected clock, never from the wall clock.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseUtcSeconds } from '@adaptive/protocol';
import type { SignedEnvelope } from '@adaptive/protocol';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createTestSigningAuthority,
  decisions,
  startFakeRuntime,
  testInstallationIndex,
} from './fake-runtime.ts';
import type { FakeRuntime, TestIndexOptions, TestSigningAuthority } from './fake-runtime.ts';
import {
  AdaptiveConfigError,
  GuardUnavailableError,
  createAdaptiveServer,
  installationIndexFromEnv,
} from './index.ts';
import type {
  AdaptiveServer,
  GuardDecision,
  IndexRefreshResult,
  InstallationIndexOptions,
} from './index.ts';
import { NOT_HUNG_MS, deadlines } from './test-clock.ts';
import { COMPLETION_INPUT_SCHEMA, captureLogger, completionInput } from './testing.ts';
import type { CapturingLogger } from './testing.ts';

const HOOK = 'job.beforeComplete';
const APP = 'fieldservice';
const ENVIRONMENT = { id: '0193a5b0-7e1c-7cc2-8b1a-6f0e5d4c3b2a', name: 'production' };
/** Guarded on HOOK in every index below. */
const GUARDED = { tenantId: 'tenant-a', actor: { id: 'user_1', roles: ['technician'] } };
/** Has no guard anywhere (until index generation 6, where it gets one). */
const GUARDLESS = { tenantId: 'tenant-b', actor: { id: 'user_2', roles: ['technician'] } };

function ms(text: string): number {
  const seconds = parseUtcSeconds(text);
  if (seconds === undefined) throw new Error(`bad time ${text}`);
  return seconds * 1000;
}

const ISSUED = '2026-12-03T00:00:00Z';
const LEASE_END = '2026-12-04T00:00:00Z';
const NOON = ms('2026-12-03T12:00:00Z');

function indexOf(overrides: Partial<TestIndexOptions> = {}): TestIndexOptions {
  return {
    app: APP,
    environment: ENVIRONMENT,
    generation: 5,
    tenants: { 'tenant-a': [HOOK, 'job.beforeCancel'] },
    issuedAt: ISSUED,
    notAfter: LEASE_END,
    ...overrides,
  };
}

let authority: TestSigningAuthority;
const signed: Record<string, SignedEnvelope> = {};

// SLH-DSA-SHA2-128s signatures take a few hundred ms each (more on a loaded machine), so every
// envelope is signed once here.
beforeAll(() => {
  // The tests run on a fixed clock (2026-12-03), so the certificates are pinned around it.
  authority = createTestSigningAuthority({ notBefore: '2026-12-01T00:00:00Z' });
  const untrusted = createTestSigningAuthority({
    rootKeyId: 'other-root',
    notBefore: '2026-12-01T00:00:00Z',
  });
  const shortCertificate = createTestSigningAuthority({
    rootKeyId: 'short-root',
    notAfter: '2026-12-03T18:00:00Z',
  });
  const sign = (overrides: Partial<TestIndexOptions> = {}, by = authority): SignedEnvelope =>
    by.signIndex(testInstallationIndex(indexOf(overrides)));
  signed['g5'] = sign();
  signed['g4'] = sign({ generation: 4 });
  signed['g6'] = sign({
    generation: 6,
    tenants: { 'tenant-a': [HOOK], 'tenant-b': [HOOK] },
  });
  signed['otherEnvironmentId'] = sign({
    environment: { id: '0193a5b0-7e1c-7cc2-8b1a-000000000000', name: ENVIRONMENT.name },
  });
  signed['otherEnvironmentName'] = sign({
    environment: { id: ENVIRONMENT.id, name: 'staging' },
  });
  signed['otherApp'] = sign({ app: 'billing' });
  signed['leaseEnded'] = sign({ notAfter: '2026-12-03T06:00:00Z' });
  signed['untrusted'] = sign({}, untrusted);
  signed['shortCertificate'] = sign({}, shortCertificate);
  shortCertificateRoot = shortCertificate.trustRoot;
}, 120_000);

let shortCertificateRoot: TestSigningAuthority['trustRoot'];

/** The g5 envelope with tenant-a's guard removed from the payload: the signature breaks. */
function tampered(): SignedEnvelope {
  const original = signed['g5'];
  if (original === undefined) throw new Error('not signed yet');
  const copy = structuredClone(original);
  Reflect.set(copy.payload, 'tenants', {});
  return copy;
}

let runtime: FakeRuntime;
let log: CapturingLogger;
let now: number;
const servers: AdaptiveServer[] = [];

beforeAll(async () => {
  runtime = await startFakeRuntime({ generation: 5 });
});
afterAll(() => runtime.close());
beforeEach(() => {
  runtime.reset();
  runtime.installationIndex = signed['g5'];
  log = captureLogger();
  now = NOON;
});
afterEach(() => {
  for (const adaptive of servers.splice(0)) adaptive.close();
  vi.useRealTimers();
});

type TestServer = AdaptiveServer & {
  evaluateAs(context: typeof GUARDED): Promise<GuardDecision>;
};

function server(index: Partial<InstallationIndexOptions> | null = {}): TestServer {
  const adaptive = createAdaptiveServer({
    appId: APP,
    environment: ENVIRONMENT.name,
    runtime: { ...runtime.config, warmUp: false },
    logger: log.logger,
    ...(index === null
      ? {}
      : {
          installationIndex: {
            trustRoot: authority.trustRoot,
            environmentId: ENVIRONMENT.id,
            refreshIntervalMs: 0,
            clock: () => now,
            ...index,
          },
        }),
  });
  adaptive.hook(HOOK, {
    version: '1.0.0',
    description: 'Outage bypass test hook.',
    input: COMPLETION_INPUT_SCHEMA,
    mode: 'guard',
    failurePolicy: 'deny',
    deadlineMs: 100,
  });
  servers.push(adaptive);
  return Object.assign(adaptive, {
    evaluateAs: (context: typeof GUARDED): Promise<GuardDecision> =>
      adaptive.evaluateGuard(HOOK, completionInput(), { context }),
  });
}

/** A server whose index cache holds `envelope` (fetched and verified through the fake). */
async function primed(
  envelope: SignedEnvelope | Uint8Array | undefined = signed['g5'],
  options: Partial<InstallationIndexOptions> = {},
): Promise<{ adaptive: TestServer; result: IndexRefreshResult | undefined }> {
  runtime.installationIndex = envelope;
  const adaptive = server(options);
  const result = await adaptive.refreshInstallationIndex();
  return { adaptive, result };
}

function bypasses(): readonly Record<string, unknown>[] {
  return log.events
    .filter((event) => event.event === 'adaptive.guard.outage_bypass')
    .map((event) => event.fields);
}

describe('outage bypass: proven guardless tenants only', () => {
  it('lets a tenant the index proves guardless through while the runtime is unreachable', async () => {
    const { adaptive, result } = await primed();
    expect(result).toEqual({ outcome: 'stored', generation: 5 });

    runtime.outage = 'unreachable';
    const decision = await adaptive.evaluateAs(GUARDLESS);
    expect(decision).toMatchObject({
      allowed: true,
      outcome: 'allowed',
      source: 'installation-index',
      generation: 5,
      reasons: [],
      outage: { kind: 'runtime_unreachable' },
    });
    // assertAllowed passes too, and every bypass leaves an audit line.
    await expect(
      adaptive.assertAllowed(HOOK, completionInput(), { context: GUARDLESS }),
    ).resolves.toMatchObject({ source: 'installation-index' });
    expect(bypasses()).toHaveLength(2);
    expect(bypasses()[0]).toMatchObject({
      hook: HOOK,
      tenant: 'tenant-b',
      generation: 5,
      kind: 'runtime_unreachable',
      traceId: decision.traceId,
    });
  });

  it('denies a tenant with a guard on the hook, during the same outage', async () => {
    const { adaptive } = await primed();
    runtime.outage = 'unreachable';
    const decision = await adaptive.evaluateAs(GUARDED);
    expect(decision).toMatchObject({
      allowed: false,
      outcome: 'unavailable',
      source: 'sdk',
      unavailable: { kind: 'runtime_unreachable' },
    });
    expect(decision.source === 'sdk' && decision.detail).toMatch(
      /no outage bypass: tenant_has_guard/,
    );
    await expect(
      adaptive.assertAllowed(HOOK, completionInput(), { context: GUARDED }),
    ).rejects.toBeInstanceOf(GuardUnavailableError);
    expect(bypasses()).toEqual([]);
  });

  it('counts a hung runtime (timeout) as an outage', async () => {
    const { adaptive } = await primed();
    runtime.outage = 'timeout';
    // The fake records the call and never answers; the SDK's deadline expires only when the
    // manual clock passes it (docs/testing.md, "How we test timing").
    const timedOut = async (context: typeof GUARDED): Promise<GuardDecision> => {
      const before = runtime.requests.length;
      const decision = adaptive.evaluateAs(context);
      await vi.waitUntil(() => runtime.requests.length > before, { timeout: NOT_HUNG_MS });
      deadlines().advance(100);
      return decision;
    };
    expect(await timedOut(GUARDLESS)).toMatchObject({
      allowed: true,
      source: 'installation-index',
      outage: { kind: 'timeout' },
    });
    expect(await timedOut(GUARDED)).toMatchObject({
      allowed: false,
      unavailable: { kind: 'timeout' },
    });
  });

  it.each([
    [
      'a 502 from something in front of it',
      (): void => {
        runtime.outage = 'error';
      },
      'runtime_rejected',
    ],
    [
      'an authenticated 503 replay_cache_full',
      (): void => {
        runtime.decide = () => decisions.status(503, 'replay_cache_full');
      },
      'runtime_rejected',
    ],
    [
      'a 200 without a valid response MAC',
      (): void => {
        runtime.impostor = true;
      },
      'unauthenticated_response',
    ],
  ] as const)('counts %s as an outage', async (_name, breakIt, kind) => {
    const { adaptive } = await primed();
    breakIt();
    expect(await adaptive.evaluateAs(GUARDLESS)).toMatchObject({
      allowed: true,
      source: 'installation-index',
      outage: { kind },
    });
    expect(await adaptive.evaluateAs(GUARDED)).toMatchObject({ allowed: false });
  });

  it.each([
    ['401 (key or clock problem)', decisions.status(401, 'unauthorized')],
    ['400 (a request the runtime refused)', decisions.status(400, 'invalid_envelope')],
    [
      'authenticated 503 installation_state_unknown',
      decisions.status(503, 'installation_state_unknown'),
    ],
  ] as const)('is not an outage: %s', async (_name, answer) => {
    const { adaptive } = await primed();
    runtime.decide = () => answer;
    expect(await adaptive.evaluateAs(GUARDLESS)).toMatchObject({
      allowed: false,
      unavailable: { kind: 'runtime_rejected' },
    });
    expect(bypasses()).toEqual([]);
  });

  it('never overrides an answer from a runtime that is up', async () => {
    const { adaptive } = await primed();
    runtime.decide = () => decisions.denied('rule from a newer install');
    expect(await adaptive.evaluateAs(GUARDLESS)).toMatchObject({
      allowed: false,
      outcome: 'denied',
      source: 'runtime',
    });
    runtime.decide = () => decisions.unavailable('trap');
    expect(await adaptive.evaluateAs(GUARDLESS)).toMatchObject({
      allowed: false,
      outcome: 'unavailable',
      source: 'runtime',
    });
  });

  it('fails closed without a trust root, and never asks for the index', async () => {
    const adaptive = server(null);
    runtime.outage = 'unreachable';
    expect(await adaptive.evaluateAs(GUARDLESS)).toMatchObject({
      allowed: false,
      unavailable: { kind: 'runtime_unreachable' },
    });
    runtime.outage = false;
    expect(await adaptive.refreshInstallationIndex()).toBeUndefined();
    expect(adaptive.installationIndexStatus()).toBeUndefined();
    expect(runtime.requests.some((r) => r.path === '/v1/installation-index')).toBe(false);
  });
});

/** Takes the runtime down and returns why the guardless tenant was not let through. */
async function refusal(adaptive: TestServer): Promise<string> {
  runtime.outage = 'unreachable';
  const decision = await adaptive.evaluateAs(GUARDLESS);
  expect(decision.allowed).toBe(false);
  expect(bypasses()).toEqual([]);
  return decision.source === 'sdk' ? decision.detail : '';
}

function indexFetches(): readonly unknown[] {
  return runtime.requests.filter((request) => request.path === '/v1/installation-index');
}

describe('outage bypass: the index must be valid, current and ours', () => {
  it('denies when the runtime has no index (404)', async () => {
    runtime.installationIndex = undefined;
    const adaptive = server();
    expect(await adaptive.refreshInstallationIndex()).toMatchObject({ outcome: 'not_found' });
    expect(await refusal(adaptive)).toMatch(/no_index/);
  });

  it('denies once the cached index lease has ended', async () => {
    const { adaptive } = await primed();
    now = ms(LEASE_END); // notAfter is exclusive
    expect(adaptive.installationIndexStatus()).toMatchObject({ generation: 5, usable: false });
    expect(await refusal(adaptive)).toMatch(/index_expired/);
  });

  it('denies once the signing certificate has expired, even within the index lease', async () => {
    const { adaptive, result } = await primed(signed['shortCertificate'], {
      trustRoot: shortCertificateRoot,
    });
    expect(result?.outcome).toBe('stored');
    now = ms('2026-12-03T18:00:00Z');
    expect(await refusal(adaptive)).toMatch(/index_expired/);
  });

  it.each([
    ['an expired index', 'leaseEnded', 'expired'],
    ['another environment id', 'otherEnvironmentId', 'wrong_environment'],
    ['another environment name', 'otherEnvironmentName', 'wrong_environment'],
    ['another app', 'otherApp', 'wrong_environment'],
    ['an untrusted root', 'untrusted', 'unknown_root'],
  ] as const)('rejects %s', async (_name, key, detail) => {
    const { adaptive, result } = await primed(signed[key]);
    expect(result).toMatchObject({ outcome: 'rejected', detail });
    expect(adaptive.installationIndexStatus()).toMatchObject({ generation: null, usable: false });
    expect(log.events.some((e) => e.event === 'adaptive.index.rejected')).toBe(true);
    expect(await refusal(adaptive)).toMatch(/no_index/);
  });

  it('rejects a tampered index (signature_invalid)', async () => {
    const { result, adaptive } = await primed(tampered());
    expect(result).toEqual({ outcome: 'rejected', detail: 'signature_invalid' });
    expect(await refusal(adaptive)).toMatch(/no_index/);
  });

  it('rejects bytes that are not an envelope', async () => {
    const { result } = await primed(new TextEncoder().encode('{"tenants":{}}'));
    expect(result).toEqual({ outcome: 'rejected', detail: 'invalid_envelope' });
  });

  it('denies when the runtime reported a newer generation than the cached index', async () => {
    const { adaptive } = await primed();
    // The runtime activated generation 6 but (still) serves the generation 5 index.
    runtime.generation = 6;
    expect(await adaptive.evaluateAs(GUARDED)).toMatchObject({ allowed: true, generation: 6 });
    await adaptive.refreshInstallationIndex();
    expect(adaptive.installationIndexStatus()).toMatchObject({
      generation: 5,
      highestSeenGeneration: 6,
      usable: false,
    });
    expect(await refusal(adaptive)).toMatch(/index_older_than_seen/);
  });

  it('takes the generation floor from health too (it can only narrow the bypass)', async () => {
    const { adaptive } = await primed();
    runtime.generation = 9;
    expect(await adaptive.runtimeHealth()).toMatchObject({ reachable: true, generation: 9 });
    await adaptive.refreshInstallationIndex();
    expect(adaptive.installationIndexStatus()).toMatchObject({ highestSeenGeneration: 9 });
    expect(await refusal(adaptive)).toMatch(/index_older_than_seen/);
  });

  it('never goes backwards: an older index is ignored', async () => {
    const { adaptive } = await primed();
    runtime.installationIndex = signed['g4'];
    expect(await adaptive.refreshInstallationIndex()).toEqual({ outcome: 'stale', generation: 4 });
    expect(adaptive.installationIndexStatus()).toMatchObject({ generation: 5, usable: true });
  });

  it('fetches the newer index when an outcome reports a newer generation', async () => {
    const { adaptive } = await primed();
    runtime.installationIndex = signed['g6'];
    runtime.generation = 6;
    expect(await adaptive.evaluateAs(GUARDLESS)).toMatchObject({
      allowed: true,
      source: 'runtime',
    });
    await vi.waitFor(() => expect(adaptive.installationIndexStatus()?.generation).toBe(6));
    // Generation 6 installed a guard for tenant-b: no bypass for it any more.
    runtime.outage = 'unreachable';
    const decision = await adaptive.evaluateAs(GUARDLESS);
    expect(decision.allowed).toBe(false);
    expect(decision.source === 'sdk' && decision.detail).toMatch(/tenant_has_guard/);
  });

  it('fetches the newer index when a slot resolution reports a newer generation', async () => {
    runtime.installationIndex = signed['g5'];
    const adaptive = createAdaptiveServer({
      appId: APP,
      environment: ENVIRONMENT.name,
      runtime: { ...runtime.config, warmUp: false },
      logger: log.logger,
      resolveContext: () => GUARDLESS,
      slotRoute: { allowedOrigins: ['http://app.test'] },
      installationIndex: {
        trustRoot: authority.trustRoot,
        environmentId: ENVIRONMENT.id,
        refreshIntervalMs: 0,
        clock: () => now,
      },
    });
    servers.push(adaptive);
    adaptive.slot('job.details.sidebar', {
      version: '1.0.0',
      description: 'Sidebar.',
      context: { type: 'object', properties: { jobId: { type: 'string' } } },
    });
    await adaptive.refreshInstallationIndex();
    runtime.installationIndex = signed['g6'];
    runtime.generation = 6;
    const response = await adaptive.handleSlotRequest(
      new Request('http://app.test/api/adaptive/slots', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-adaptive-request': '1',
          origin: 'http://app.test',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ slot: 'job.details.sidebar', slotContext: { jobId: 'job_1' } }),
      }),
    );
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(adaptive.installationIndexStatus()?.generation).toBe(6));
  });

  it('refreshes periodically, and close() stops it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const adaptive = server({ refreshIntervalMs: 1000 });
    await vi.waitFor(() => expect(indexFetches()).toHaveLength(1)); // the first fetch at start
    vi.advanceTimersByTime(1000);
    await vi.waitFor(() => expect(indexFetches()).toHaveLength(2));
    adaptive.close();
    vi.advanceTimersByTime(5000);
    expect(indexFetches()).toHaveLength(2);
  });
});

describe('runtime states (Phase 3) deny', () => {
  it.each([
    ['expired', 'snapshot_expired', /lease ended/],
    ['unknown', 'state_unknown', /no valid installation snapshot/],
  ] as const)(
    'state %s: guards are unavailable (%s), even for guardless tenants',
    async (state, kind, text) => {
      const { adaptive } = await primed();
      runtime.health = { mode: 'managed', state };
      const decision = await adaptive.evaluateAs(GUARDLESS);
      expect(decision).toMatchObject({
        allowed: false,
        outcome: 'unavailable',
        source: 'runtime',
        unavailable: { kind },
      });
      expect(bypasses()).toEqual([]);
      const line = log.events.find((e) => e.event === 'adaptive.guard.unavailable');
      expect(line?.fields).toMatchObject({ kind });
      expect(String(line?.fields['detail'])).toMatch(text);
    },
  );

  it('the kill switch denying everything blocks a tenant without features (kill_switch)', async () => {
    const { adaptive } = await primed();
    runtime.decide = () => decisions.unavailable('kill_switch');
    expect(await adaptive.evaluateAs(GUARDLESS)).toMatchObject({
      allowed: false,
      outcome: 'unavailable',
      source: 'runtime',
      unavailable: { kind: 'kill_switch' },
    });
    expect(bypasses()).toEqual([]);
    const line = log.events.find((e) => e.event === 'adaptive.guard.unavailable');
    expect(line?.fields).toMatchObject({ kind: 'kill_switch' });
    expect(String(line?.fields['detail'])).toMatch(/kill switch denies everything/);
  });

  it('health reports mode, state, generation and lease end', async () => {
    const adaptive = server(null);
    runtime.health = { mode: 'managed', state: 'active', notAfter: LEASE_END };
    expect(await adaptive.runtimeHealth()).toMatchObject({
      reachable: true,
      healthy: true,
      mode: 'managed',
      state: 'active',
      generation: 5,
      notAfter: LEASE_END,
    });
    runtime.health = { mode: 'managed', state: 'expired', notAfter: '2026-12-02T00:00:00Z' };
    expect(await adaptive.runtimeHealth()).toMatchObject({
      healthy: false,
      state: 'expired',
      notAfter: '2026-12-02T00:00:00Z',
    });
    runtime.health = { mode: 'managed', state: 'unknown' };
    expect(await adaptive.runtimeHealth()).toMatchObject({
      healthy: false,
      state: 'unknown',
      generation: null,
      notAfter: null,
    });
    expect(log.events.filter((e) => e.event === 'adaptive.runtime.state')).toHaveLength(2);
    // A Phase 1/2 runtime reports no state: active when its state is known.
    runtime.health = {};
    expect(await adaptive.runtimeHealth()).toMatchObject({
      healthy: true,
      mode: undefined,
      state: 'active',
      notAfter: null,
    });
  });

  it('health carries the index status when the bypass is configured', async () => {
    const { adaptive } = await primed();
    expect(await adaptive.runtimeHealth()).toMatchObject({
      installationIndex: { generation: 5, notAfter: LEASE_END, usable: true },
    });
    runtime.outage = 'unreachable';
    expect(await adaptive.runtimeHealth()).toMatchObject({
      reachable: false,
      installationIndex: { generation: 5 },
    });
  });
});

describe('configuration', () => {
  it.each([
    ['a trust root that is not one', { trustRoot: '{"protocol":1,"roots":[]}' }],
    ['an environment id that is not a UUID', { environmentId: 'production' }],
    ['a refresh interval below 1 s', { refreshIntervalMs: 10 }],
  ] as const)('refuses %s', (_name, override) => {
    expect(() => server(override)).toThrow(AdaptiveConfigError);
  });

  it('accepts the trust root as JSON text or bytes', async () => {
    const text = JSON.stringify(authority.trustRoot);
    const fromText = server({ trustRoot: text });
    expect(await fromText.refreshInstallationIndex()).toMatchObject({ outcome: 'stored' });
    const fromBytes = server({ trustRoot: new TextEncoder().encode(text) });
    expect(await fromBytes.refreshInstallationIndex()).toMatchObject({ outcome: 'stored' });
  });

  it('reads ADAPTIVE_TRUST_ROOT (a file or inline JSON) and ADAPTIVE_ENVIRONMENT_ID', () => {
    const text = JSON.stringify(authority.trustRoot);
    const file = join(mkdtempSync(join(tmpdir(), 'p3s-trust-')), 'trust-root.json');
    writeFileSync(file, text);
    expect(installationIndexFromEnv({})).toBeUndefined();
    expect(
      installationIndexFromEnv({
        ADAPTIVE_TRUST_ROOT: file,
        ADAPTIVE_ENVIRONMENT_ID: ENVIRONMENT.id,
      }),
    ).toEqual({ trustRoot: text, environmentId: ENVIRONMENT.id });
    expect(
      installationIndexFromEnv({
        ADAPTIVE_TRUST_ROOT: text,
        ADAPTIVE_ENVIRONMENT_ID: ENVIRONMENT.id,
      }),
    ).toEqual({ trustRoot: text, environmentId: ENVIRONMENT.id });
    expect(() => installationIndexFromEnv({ ADAPTIVE_TRUST_ROOT: file })).toThrow(
      /ADAPTIVE_ENVIRONMENT_ID/,
    );
    expect(() =>
      installationIndexFromEnv({
        ADAPTIVE_TRUST_ROOT: join(tmpdir(), 'p3s-missing', 'nope.json'),
        ADAPTIVE_ENVIRONMENT_ID: ENVIRONMENT.id,
      }),
    ).toThrow(AdaptiveConfigError);
  });
});

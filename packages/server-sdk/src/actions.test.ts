import { validateValue } from '@eachform/protocol';
import type { ActionAuditEvent } from '@eachform/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { z } from 'zod';

import { authorized } from './authorized.ts';
import { ActionError, EachformConfigError } from './errors.ts';
import type { ActionCallArgs, ActionRunArgs } from './registry.ts';
import { createEachformServer } from './server.ts';
import type { EachformServerOptions } from './server.ts';
import type { StorageAdapter } from './storage/adapter.ts';
import { deadlines, deferred } from './test-clock.ts';
import { faultyStore } from './test-phase2.ts';
import type { FaultyStore } from './test-phase2.ts';
import { captureLogger } from './testing.ts';
import type { CapturingLogger } from './testing.ts';

const TENANT_A = { tenantId: 'tenant-a', actor: { id: 'user-1', roles: ['technician'] } };
const TENANT_B = { tenantId: 'tenant-b', actor: { id: 'user-9', roles: ['technician'] } };
const KEY = '0123456789abcdef0123456789abcdef';
const SECRET_NOTE = 'confidential-note-7f3a';

const Input = z.strictObject({ jobId: z.string().max(64), note: z.string().max(200) });
const Output = z.strictObject({ recorded: z.boolean(), jobId: z.string() });
type In = z.infer<typeof Input>;

let storage: FaultyStore;
let audits: ActionAuditEvent[];
let capture: CapturingLogger;
type AuthorizeFn = (args: ActionCallArgs<In>) => unknown;
type RunFn = (args: ActionRunArgs<In, undefined, unknown>) => unknown;
let authorize: Mock<AuthorizeFn>;
let run: Mock<RunFn>;

/** Makes the next `run` never settle; resolves once it started (its 200 ms timeout is armed). */
function hangOnce(): Promise<void> {
  const started = deferred();
  run.mockImplementationOnce(() => {
    started.resolve();
    return new Promise(() => undefined);
  });
  return started.promise;
}

/** Lets the action's 200 ms timeout pass on the manual clock once `started`, then awaits `call`. */
async function afterTimeout<T>(started: Promise<void>, call: Promise<T>): Promise<T> {
  await started;
  deadlines().advance(200);
  return call;
}

/** The ActionError a refused or failed call rejects with. */
async function refused(call: Promise<unknown>): Promise<ActionError> {
  try {
    await call;
  } catch (error) {
    if (error instanceof ActionError) return error;
    throw error;
  }
  throw new Error('expected an ActionError');
}

function build(options: Partial<EachformServerOptions> = {}) {
  const server = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    permissions: { 'inspections.write': { description: 'Record inspections' } },
    storage,
    onAudit: (event) => {
      validateValue('action-audit-event', event);
      audits.push(event);
    },
    logger: capture.logger,
    ...options,
  });
  const handle = server.action('jobs.recordInspection', {
    version: '1.0.0',
    description: 'Records a verified inspection for a job.',
    input: Input,
    output: Output,
    permissions: ['inspections.write'],
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    authorize: (args) => authorize(args) as boolean,
    run: (args) => run(args),
    timeoutMs: 200,
  });
  return { server, handle };
}

beforeEach(() => {
  storage = faultyStore();
  audits = [];
  capture = captureLogger();
  authorize = vi.fn<AuthorizeFn>(() => true);
  run = vi.fn<RunFn>(({ input }) => ({ recorded: true, jobId: input.jobId }));
});

afterEach(() => {
  vi.useRealTimers();
});

const input = { jobId: 'job_1', note: SECRET_NOTE };

describe('registration', () => {
  it('exports the action in the contract with its schemas and permissions', () => {
    const { server } = build();
    const { bundle } = server.exportContract();
    expect(bundle.actions['jobs.recordInspection']).toEqual({
      version: '1.0.0',
      description: 'Records a verified inspection for a job.',
      input: 'action.jobs.recordInspection.input',
      output: 'action.jobs.recordInspection.output',
      permissions: ['inspections.write'],
    });
    expect(bundle.schemas['action.jobs.recordInspection.input']).toMatchObject({ type: 'object' });
  });

  it('rejects duplicates, missing functions, undeclared permissions and bad timeouts', () => {
    const { server } = build();
    const base = {
      version: '1.0.0',
      description: 'x',
      input: Input,
      output: Output,
      authorize: () => true,
      run: () => ({ recorded: true, jobId: 'x' }),
    };
    expect(() => server.action('jobs.recordInspection', base)).toThrow(EachformConfigError);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- misuse on purpose
    expect(() => server.action('jobs.other', { ...base, run: undefined as never })).toThrow(
      /authorize and run/,
    );
    expect(() => server.action('jobs.other', { ...base, permissions: ['nope.write'] })).toThrow(
      EachformConfigError,
    );
    expect(() => server.action('jobs.other', { ...base, timeoutMs: 0 })).toThrow(/timeoutMs/);
    expect(() => server.action('jobs.other', { ...base, timeoutMs: 60_001 })).toThrow(/timeoutMs/);
  });

  it('warns once when actions cannot be called (no onAudit or storage)', () => {
    build({ onAudit: undefined });
    expect(capture.events.filter((e) => e.event === 'eachform.action.not_callable')).toHaveLength(
      1,
    );
  });
});

describe('a call', () => {
  it('runs authorize first with the trusted context, then run with the grant and key', async () => {
    authorize.mockImplementation(() => authorized({ job: 'loaded' }));
    const { handle } = build();
    const output = await handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY });
    expect(output).toEqual({ recorded: true, jobId: 'job_1' });
    expect(authorize).toHaveBeenCalledTimes(1);
    const authArgs = authorize.mock.calls[0]?.[0];
    expect(authArgs?.tenantId).toBe('tenant-a');
    expect(authArgs?.actor).toEqual(TENANT_A.actor);
    expect(authArgs?.input).toEqual(input);
    const runArgs = run.mock.calls[0]?.[0];
    expect(runArgs?.authorized).toEqual({ job: 'loaded' });
    expect(runArgs?.idempotencyKey).toBe(KEY);
    expect(runArgs?.feature).toBeUndefined();
    expect(authorize.mock.invocationCallOrder[0]).toBeLessThan(
      run.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('validates input before authorize', async () => {
    const { handle } = build();
    const invalid: unknown = { jobId: 'job_1', note: 3 };
    const error = await refused(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- invalid on purpose
      handle.invoke(invalid as In, { context: TENANT_A, idempotencyKey: KEY }),
    );
    expect(error).toBeInstanceOf(ActionError);
    expect(error.code).toBe('invalid_action_input');
    expect(error.status).toBe(422);
    expect(authorize).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(audits.map((a) => a.outcome)).toEqual(['invalid_input']);
  });

  it.each([
    ['false', () => false],
    ['a truthy record', () => ({ value: 'record' })],
    ['a look-alike grant', () => ({ value: 1, ok: true })],
  ])('refuses when authorize returns %s, before run and before any write', async (_, result) => {
    authorize.mockImplementation(result);
    const { handle } = build();
    const error = await refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }));
    expect(error.code).toBe('action_denied');
    expect(error.status).toBe(403);
    expect(run).not.toHaveBeenCalled();
    expect(storage.commits).toBe(0);
    expect(audits.map((a) => a.outcome)).toEqual(['denied']);
  });

  it('fails closed when authorize throws', async () => {
    authorize.mockImplementation(() => {
      throw new Error('db down');
    });
    const { handle } = build();
    const error = await refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }));
    expect(error.code).toBe('action_failed');
    expect(error.diagnosticId).toMatch(/^[0-9a-f]{32}$/);
    expect(run).not.toHaveBeenCalled();
  });

  it('rejects output that fails the output schema', async () => {
    run.mockImplementation(() => ({ recorded: 'yes' }));
    const { handle } = build();
    const error = await refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }));
    expect(error.code).toBe('action_failed');
  });

  it.each([['onAudit'], ['storage']])('fails closed without %s', async (missing) => {
    const { handle } = build({ [missing]: undefined });
    const error = await refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }));
    expect(error.code).toBe('action_unavailable');
    expect(error.status).toBe(503);
    expect(authorize).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('maps errors to problem details without internals', async () => {
    authorize.mockImplementation(() => false);
    const { handle } = build();
    const error = await refused(
      handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY, traceId: 'a'.repeat(32) }),
    );
    const response = error.toResponse();
    expect(response.status).toBe(403);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
    expect(await response.json()).toEqual({
      type: 'about:blank',
      title: 'Action not allowed',
      status: 403,
      detail: 'You are not allowed to do this.',
      code: 'action_denied',
      traceId: 'a'.repeat(32),
    });
  });
});

describe('idempotency', () => {
  it('replays the stored result for the same key: run is called once', async () => {
    let count = 0;
    run.mockImplementation(({ input: value }) => {
      count += 1;
      return { recorded: count === 1, jobId: value.jobId };
    });
    const { handle } = build();
    const first = await handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY });
    const second = await handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY });
    expect(second).toEqual(first);
    expect(run).toHaveBeenCalledTimes(1);
    expect(audits.map((a) => a.outcome)).toEqual(['succeeded', 'replayed']);
    // authorize still runs on a replay: a revoked user does not get stored results.
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  it('keeps tenants independent: the same key in another tenant runs again', async () => {
    const { handle } = build();
    await handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY });
    await handle.invoke(input, { context: TENANT_B, idempotencyKey: KEY });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.map((call) => call[0].tenantId)).toEqual(['tenant-a', 'tenant-b']);
    const keys = storage.inner.keys();
    // One entry per tenant, and each tenant's own count of live entries (its quota).
    expect(keys).toEqual([
      'eachform/v1/app_fieldservice/development/tenant-a/_sys/action-count/n',
      `eachform/v1/app_fieldservice/development/tenant-a/_sys/actions/jobs.recordInspection/${KEY}`,
      'eachform/v1/app_fieldservice/development/tenant-b/_sys/action-count/n',
      `eachform/v1/app_fieldservice/development/tenant-b/_sys/actions/jobs.recordInspection/${KEY}`,
    ]);
  });

  it('refuses a key reused with other input or by another actor', async () => {
    const { handle } = build();
    await handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY });
    const other = await refused(
      handle.invoke({ ...input, note: 'different' }, { context: TENANT_A, idempotencyKey: KEY }),
    );
    expect(other.code).toBe('idempotency_conflict');
    expect(other.status).toBe(409);
    const otherActor = await refused(
      handle.invoke(input, {
        context: { tenantId: 'tenant-a', actor: { id: 'user-2', roles: [] } },
        idempotencyKey: KEY,
      }),
    );
    expect(otherActor.code).toBe('idempotency_conflict');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('runs once for concurrent calls with one key', async () => {
    let release: (() => void) | undefined;
    run.mockImplementation(
      ({ input: value }) =>
        new Promise((resolve) => {
          release = () => resolve({ recorded: true, jobId: value.jobId });
        }),
    );
    const { handle } = build();
    const first = handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    const second = await refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }));
    expect(second.code).toBe('action_in_progress');
    release?.();
    await expect(first).resolves.toEqual({ recorded: true, jobId: 'job_1' });
    await expect(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY })).resolves.toEqual(
      { recorded: true, jobId: 'job_1' },
    );
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('releases the key when run throws, so a retry runs again', async () => {
    run.mockImplementationOnce(() => {
      throw new Error('host db down');
    });
    const { handle } = build();
    const error = await refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }));
    expect(error.code).toBe('action_failed');
    await expect(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY })).resolves.toEqual(
      { recorded: true, jobId: 'job_1' },
    );
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('keeps the key locked after a timeout (the effect is unknown)', async () => {
    const started = hangOnce();
    const { handle } = build();
    const error = await afterTimeout(
      started,
      refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY })),
    );
    expect(error.code).toBe('action_timeout');
    expect(error.status).toBe(504);
    const retry = await refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }));
    expect(retry.code).toBe('action_in_progress');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('forgets a result after 24 hours', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    const { handle } = build();
    await handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY });
    vi.setSystemTime(new Date('2026-12-01T23:59:00Z'));
    await handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY });
    expect(run).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-12-02T00:00:01Z'));
    await handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('is unavailable when storage fails, and never runs', async () => {
    const { handle } = build();
    storage.failNext = 'get';
    const error = await refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }));
    expect(error.code).toBe('action_unavailable');
    expect(run).not.toHaveBeenCalled();
  });

  it('rejects a malformed key', async () => {
    const { handle } = build();
    const error = await refused(
      handle.invoke(input, { context: TENANT_A, idempotencyKey: 'short' }),
    );
    expect(error.code).toBe('invalid_action_input');
  });
});

/** Every commit fails while `down` is set (a storage outage after `run`). */
function outage(store: FaultyStore): { down: boolean; adapter: StorageAdapter } {
  const state = { down: false };
  return {
    get down() {
      return state.down;
    },
    set down(value) {
      state.down = value;
    },
    adapter: {
      get: (key) => store.get(key),
      scan: (prefix, options) => store.scan(prefix, options),
      commit: (ops) => (state.down ? Promise.reject(new Error('storage down')) : store.commit(ops)),
    },
  };
}

function at(iso: string): void {
  vi.setSystemTime(new Date(iso));
}

function keyOf(n: number): string {
  return n.toString(16).padStart(32, '0');
}

/** The tenant's idempotency entries. */
function entries(tenant = 'tenant-a'): string[] {
  return storage.inner.keys().filter((key) => key.includes(`/${tenant}/_sys/actions/`));
}

/** The tenant's live entry count (its quota counter). */
async function liveCount(tenant = 'tenant-a'): Promise<number> {
  const entry = await storage.inner.get(
    `eachform/v1/app_fieldservice/development/${tenant}/_sys/action-count/n`,
  );
  if (!entry) return 0;
  const parsed: { count: number } = JSON.parse(new TextDecoder().decode(entry.value));
  return parsed.count;
}

describe('outcome unknown (WP-P2R finding 3)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at('2026-12-03T10:00:00Z');
  });

  it('retries storing the result, so a short blip loses nothing', async () => {
    const { handle } = build();
    run.mockImplementation(({ input: value }) => {
      storage.failNext = 'commit';
      return { recorded: true, jobId: value.jobId };
    });
    await handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY });
    at('2026-12-03T11:00:00Z');
    await expect(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY })).resolves.toEqual(
      { recorded: true, jobId: 'job_1' },
    );
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('never runs again when the result could not be stored at all', async () => {
    const broken = outage(storage);
    const { handle } = build({ storage: broken.adapter });
    run.mockImplementation(({ input: value }) => {
      broken.down = true;
      return { recorded: true, jobId: value.jobId };
    });
    // The effect committed; the caller gets the output.
    await expect(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY })).resolves.toEqual(
      { recorded: true, jobId: 'job_1' },
    );
    expect(capture.events.map((event) => event.event)).toContain(
      'eachform.action.result_not_stored',
    );
    broken.down = false;
    // During the lease: in progress. After it (timeoutMs + 60 s): unknown, for 24 h.
    const during = await refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }));
    expect(during.code).toBe('action_in_progress');
    for (const time of ['2026-12-03T10:01:01Z', '2026-12-04T09:00:00Z']) {
      at(time);
      // oxlint-disable-next-line no-await-in-loop -- one retry after the other
      const after = await refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }));
      expect(after.code).toBe('action_outcome_unknown');
      expect(after.status).toBe(409);
    }
    expect(run).toHaveBeenCalledTimes(1);
    expect(audits.map((event) => [event.outcome, event.code])).toEqual([
      ['succeeded', undefined],
      ['failed', 'action_in_progress'],
      ['failed', 'action_outcome_unknown'],
      ['failed', 'action_outcome_unknown'],
    ]);
  });

  it('records an output too large to store as unknown: the caller gets it, a replay never runs', async () => {
    const big = 'x'.repeat(70 * 1024);
    const { handle } = build();
    run.mockImplementation(({ input: value }) => ({ recorded: true, jobId: value.jobId + big }));
    const output = await handle.invoke(
      { jobId: 'job_1', note: 'n' },
      { context: TENANT_A, idempotencyKey: KEY },
    );
    expect(output).toMatchObject({ recorded: true });
    expect(capture.events.map((event) => event.event)).toContain(
      'eachform.action.output_too_large',
    );
    const replay = await refused(
      handle.invoke({ jobId: 'job_1', note: 'n' }, { context: TENANT_A, idempotencyKey: KEY }),
    );
    expect(replay.code).toBe('action_outcome_unknown');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('records invalid output as unknown at once (no lease to wait for)', async () => {
    const { handle } = build();
    run.mockReturnValue({ recorded: 'yes' });
    const error = await refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }));
    expect(error.code).toBe('action_failed');
    const replay = await refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }));
    expect(replay.code).toBe('action_outcome_unknown');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('turns a timed-out call into unknown once its lease runs out, never a second run', async () => {
    const started = hangOnce();
    const { handle } = build();
    const timedOut = await afterTimeout(
      started,
      refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY })),
    );
    expect(timedOut.code).toBe('action_timeout');
    at('2026-12-03T10:05:00Z');
    const later = await refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }));
    expect(later.code).toBe('action_outcome_unknown');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('lets the key go only after 24 hours of retention', async () => {
    const started = hangOnce();
    const { handle } = build();
    await afterTimeout(
      started,
      refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY })),
    );
    at('2026-12-04T10:00:00Z');
    expect(
      (await refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }))).code,
    ).toBe('action_outcome_unknown');
    at('2026-12-04T10:02:00Z');
    await expect(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY })).resolves.toEqual(
      { recorded: true, jobId: 'job_1' },
    );
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('retention and quota (WP-P2R finding 4)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at('2026-12-03T10:00:00Z');
  });

  it('counts live entries per tenant and refuses new keys beyond the quota', async () => {
    const { handle } = build({ maxActionResultsPerTenant: 3 });
    for (let n = 0; n < 3; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- sequential calls
      await handle.invoke(input, { context: TENANT_A, idempotencyKey: keyOf(n) });
    }
    expect(await liveCount()).toBe(3);
    const error = await refused(
      handle.invoke(input, { context: TENANT_A, idempotencyKey: keyOf(3) }),
    );
    expect(error.code).toBe('action_quota_exceeded');
    expect(error.status).toBe(429);
    // A replay of a stored key still works, and another tenant has its own quota.
    await handle.invoke(input, { context: TENANT_A, idempotencyKey: keyOf(0) });
    await handle.invoke(input, { context: TENANT_B, idempotencyKey: keyOf(3) });
    expect(run).toHaveBeenCalledTimes(4);
    // A day later the expired entries make room (swept before refusing).
    at('2026-12-04T10:00:01Z');
    await handle.invoke(input, { context: TENANT_A, idempotencyKey: keyOf(4) });
    expect(entries()).toHaveLength(1);
    expect(await liveCount()).toBe(1);
  });

  it('a released key gives its quota back', async () => {
    const { handle } = build();
    run.mockImplementationOnce(() => {
      throw new Error('host db down');
    });
    await refused(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }));
    expect(entries()).toEqual([]);
    expect(await liveCount()).toBe(0);
  });

  it('sweepActionResults deletes only expired entries, page by page', async () => {
    const { server, handle } = build();
    for (let n = 0; n < 70; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- sequential calls
      await handle.invoke(input, { context: TENANT_A, idempotencyKey: keyOf(n) });
    }
    at('2026-12-04T09:00:00Z');
    await handle.invoke(input, { context: TENANT_A, idempotencyKey: keyOf(100) });
    at('2026-12-04T10:00:01Z');
    const report = await server.sweepActionResults({ tenantId: 'tenant-a' });
    expect(report).toEqual({ deleted: 70, scanned: 71, complete: true });
    expect(entries()).toHaveLength(1);
    expect(await liveCount()).toBe(1);
    await expect(server.sweepActionResults({ tenantId: 'tenant-a', maxPages: 0 })).rejects.toThrow(
      EachformConfigError,
    );
  });

  it('rejects an invalid quota', () => {
    for (const quota of [0, 1.5, 10_000_001]) {
      expect(() => build({ maxActionResultsPerTenant: quota })).toThrow(EachformConfigError);
    }
  });
});

describe('audit', () => {
  it('emits a protocol action-audit-event: actor, action, digest, outcome, never raw input', async () => {
    const { handle } = build();
    await handle.invoke(input, {
      context: TENANT_A,
      idempotencyKey: KEY,
      traceId: 'b'.repeat(32),
    });
    expect(audits).toHaveLength(1);
    const [event] = audits;
    expect(event).toEqual({
      appId: 'app_fieldservice',
      environment: 'development',
      tenantId: 'tenant-a',
      actorId: TENANT_A.actor.id,
      action: 'jobs.recordInspection',
      actionVersion: '1.0.0',
      inputDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      idempotencyKey: KEY,
      outcome: 'succeeded',
      traceId: 'b'.repeat(32),
      at: expect.stringMatching(/Z$/),
      durationMs: expect.any(Number),
    });
    expect(event?.inputDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(JSON.stringify(audits)).not.toContain(SECRET_NOTE);
    expect(JSON.stringify(capture.events)).not.toContain(SECRET_NOTE);
  });

  it('audits refusals and failures too', async () => {
    authorize.mockImplementationOnce(() => false);
    run.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    const { handle } = build();
    await handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }).catch(() => undefined);
    await handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }).catch(() => undefined);
    expect(audits.map((a) => [a.outcome, a.code])).toEqual([
      ['denied', 'action_denied'],
      ['failed', 'action_failed'],
    ]);
    expect(audits[1]?.diagnosticId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('folds conflicts, timeouts and storage failures into failed, keeping the code', async () => {
    const started = hangOnce();
    const { handle } = build();
    await afterTimeout(
      started,
      handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }).catch(() => undefined),
    );
    await handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY }).catch(() => undefined);
    storage.failNext = 'get';
    const other = 'fedcba9876543210fedcba9876543210';
    await handle.invoke(input, { context: TENANT_A, idempotencyKey: other }).catch(() => undefined);
    expect(audits.map((a) => [a.outcome, a.code])).toEqual([
      ['failed', 'action_timeout'],
      ['failed', 'action_in_progress'],
      ['failed', 'action_unavailable'],
    ]);
  });

  it('does not audit calls that have no action or no JSON input (host code errors)', async () => {
    const { handle } = build();
    const cyclic: Record<string, unknown> = { jobId: 'job_1' };
    cyclic['self'] = cyclic;
    const error = await refused(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- not JSON on purpose
      handle.invoke(cyclic as unknown as In, { context: TENANT_A, idempotencyKey: KEY }),
    );
    expect(error.code).toBe('invalid_action_input');
    expect(audits).toEqual([]);
  });

  it('logs an onAudit failure without undoing the call', async () => {
    const { handle } = build({
      onAudit: () => {
        throw new Error('audit sink down');
      },
    });
    await expect(handle.invoke(input, { context: TENANT_A, idempotencyKey: KEY })).resolves.toEqual(
      { recorded: true, jobId: 'job_1' },
    );
    expect(capture.events.some((e) => e.event === 'eachform.action.audit_failed')).toBe(true);
  });
});

describe('slot allowlist', () => {
  const slot = {
    version: '1.0.0',
    description: 'Sidebar of the job details page.',
    context: z.strictObject({ jobId: z.string() }),
  };

  it('accepts registered actions whose permissions the slot requires', () => {
    const { server } = build();
    expect(() =>
      server.slot('job.details.sidebar', {
        ...slot,
        permissions: ['inspections.write'],
        actions: ['jobs.recordInspection'],
      }),
    ).not.toThrow();
    // Host configuration only: the contract does not mention the allowlist.
    expect(JSON.stringify(server.exportContract().bundle.slots)).not.toContain(
      'jobs.recordInspection',
    );
  });

  it('rejects unknown or duplicate actions, and accepts any registered one', () => {
    const { server } = build();
    expect(() => server.slot('job.a', { ...slot, actions: ['jobs.unknown'] })).toThrow(
      /action jobs.unknown is not registered/,
    );
    expect(() =>
      server.slot('job.b', {
        ...slot,
        permissions: ['inspections.write'],
        actions: ['jobs.recordInspection', 'jobs.recordInspection'],
      }),
    ).toThrow(/listed twice/);
    // An action keeps its own permissions: the runtime withholds a panel whose installation
    // was not granted them.
    expect(() =>
      server.slot('job.c', { ...slot, actions: ['jobs.recordInspection'] }),
    ).not.toThrow();
    const notAnArray: unknown = 'jobs.x';
    expect(() =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- misuse on purpose
      server.slot('job.d', { ...slot, actions: notAnArray as string[] }),
    ).toThrow(/actions must be an array/);
  });
});

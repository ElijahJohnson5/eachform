// Typed guard errors that map to a host's own responses in a few lines (integration report
// F11): stable codes, a suggested status, reasons with defaults, problem details.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AdaptiveConfigError,
  GuardBlockedError,
  GuardDeniedError,
  GuardUnavailableError,
} from './errors.ts';
import { decisions, startFakeRuntime } from './fake-runtime.ts';
import type { FakeRuntime } from './fake-runtime.ts';
import { createAdaptiveServer } from './server.ts';
import type { AdaptiveServer } from './server.ts';
import { COMPLETION_INPUT_SCHEMA, TENANT_A, captureLogger, completionInput } from './testing.ts';

let runtime: FakeRuntime;
let adaptive: AdaptiveServer;

beforeEach(async () => {
  runtime = await startFakeRuntime();
  adaptive = createAdaptiveServer({
    appId: 'app_1',
    environment: 'development',
    runtime: runtime.config,
    logger: captureLogger().logger,
  });
});

afterEach(async () => {
  await runtime.close();
});

function hook(errorCodes?: { denied?: string; unavailable?: string }) {
  return adaptive.hook('job.beforeComplete', {
    version: '1.0.0',
    description: 'Error mapping test hook.',
    input: COMPLETION_INPUT_SCHEMA,
    mode: 'guard',
    failurePolicy: 'deny',
    deadlineMs: 100,
    ...(errorCodes === undefined ? {} : { errorCodes }),
  });
}

async function blocked(guard: ReturnType<typeof hook>): Promise<GuardBlockedError> {
  const error: unknown = await guard
    .assertAllowed(completionInput(), { context: TENANT_A })
    .catch((caught: unknown) => caught);
  if (!(error instanceof GuardBlockedError)) throw new Error('expected a GuardBlockedError');
  return error;
}

describe('GuardDeniedError', () => {
  it('has a stable code, 422, reasons with defaults and problem details', async () => {
    runtime.decide = () => ({
      outcome: 'denied',
      reasons: [
        { feature: 'compliance', reasonCode: 'photos.missing', message: '3 photos required' },
        { feature: 'other' },
      ],
    });
    const error = await blocked(hook());
    expect(error).toBeInstanceOf(GuardDeniedError);
    expect(error).toMatchObject({ code: 'guard_denied', status: 422 });
    expect(error.blockReasons).toEqual([
      { feature: 'compliance', code: 'photos.missing', message: '3 photos required' },
      {
        feature: 'other',
        code: 'blocked',
        message: 'Blocked by a rule installed for this account.',
      },
    ]);
    expect(error.toProblemDetails()).toEqual({
      type: 'about:blank',
      title: 'Blocked by a rule',
      status: 422,
      detail: '3 photos required; Blocked by a rule installed for this account.',
      code: 'guard_denied',
      reasons: error.blockReasons,
      traceId: error.traceId,
    });
  });

  it('becomes a problem+json Response', async () => {
    runtime.decide = () => decisions.denied('Add photos');
    const response = (await blocked(hook())).toResponse({ title: 'Job can’t be completed yet' });
    expect(response.status).toBe(422);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({
      title: 'Job can’t be completed yet',
      detail: 'Add photos',
      reasons: [{ feature: 'test-feature', code: 'blocked', message: 'Add photos' }],
    });
  });
});

describe('GuardUnavailableError', () => {
  it.each([
    ['runtime unavailable', () => decisions.unavailable('trap')],
    ['runtime refused', () => decisions.status(503)],
  ])('%s: 503 with a generic detail and nothing internal', async (_label, decide) => {
    runtime.decide = decide;
    const error = await blocked(hook());
    expect(error).toBeInstanceOf(GuardUnavailableError);
    expect(error).toMatchObject({ code: 'guard_unavailable', status: 503 });
    const body = JSON.stringify(error.toProblemDetails());
    expect(body).toContain(error.traceId);
    for (const internal of [runtime.url, '127.0.0.1', 'trap', 'runtime_rejected', 'HTTP 503']) {
      expect(body).not.toContain(internal);
    }
    expect(error.toProblemDetails()).toMatchObject({ status: 503, reasons: [] });
  });
});

describe('errorCodes', () => {
  it("uses the host's codes, and they are not part of the contract", async () => {
    const plain = adaptive.exportContract().digest;
    const guard = hook({ denied: 'completion_blocked', unavailable: 'completion_unavailable' });
    const other = createAdaptiveServer({
      appId: 'app_1',
      environment: 'development',
      logger: captureLogger().logger,
    });
    other.hook('job.beforeComplete', {
      version: '1.0.0',
      description: 'Error mapping test hook.',
      input: COMPLETION_INPUT_SCHEMA,
      mode: 'guard',
      failurePolicy: 'deny',
      deadlineMs: 100,
    });
    expect(adaptive.exportContract().digest).toBe(other.exportContract().digest);
    expect(adaptive.exportContract().digest).not.toBe(plain);

    runtime.decide = () => decisions.denied('no');
    expect((await blocked(guard)).toProblemDetails().code).toBe('completion_blocked');
    runtime.decide = () => decisions.status(401);
    expect((await blocked(guard)).code).toBe('completion_unavailable');
  });

  it.each(['', 'Completion', 'with space', 'x'.repeat(65)])('rejects the code %j', (code) => {
    expect(() => hook({ denied: code })).toThrow(AdaptiveConfigError);
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createEachformServer } from './server.ts';
import type { EachformServer } from './server.ts';
import { deadlines, deferred } from './test-clock.ts';
import { TEST_KEY_ID, TEST_SECRET_HEX, captureLogger, startFakeRuntime } from './testing.ts';
import type { FakeRuntime } from './testing.ts';

const HEALTHY = {
  status: 'ok',
  protocol: 1,
  installationState: 'known',
  generation: 4,
  runtimeVersion: '0.1.0',
};

let runtime: FakeRuntime;
let eachform: EachformServer;

beforeEach(async () => {
  runtime = await startFakeRuntime(() => ({ body: HEALTHY }), { health: 'handler' });
  eachform = createEachformServer({
    appId: 'app_1',
    environment: 'development',
    runtime: { url: runtime.url, keyId: TEST_KEY_ID, secret: TEST_SECRET_HEX, warmUp: false },
    logger: captureLogger().logger,
  });
});

afterEach(async () => {
  await runtime.close();
});

describe('runtimeHealth', () => {
  it('reports a healthy runtime via unsigned GET /v1/health', async () => {
    const report = await eachform.runtimeHealth();
    expect(report).toMatchObject({ reachable: true, healthy: true, health: HEALTHY });
    const [request] = runtime.requests;
    expect(request?.method).toBe('GET');
    expect(request?.path).toBe('/v1/health');
    expect(request?.headers['x-adaptive-signature']).toBeUndefined();
  });

  it('is reachable but unhealthy while the installation state is unknown', async () => {
    runtime.handler = () => ({
      body: { status: 'ok', protocol: 1, installationState: 'unknown', runtimeVersion: '0.1.0' },
    });
    expect(await eachform.runtimeHealth()).toMatchObject({ reachable: true, healthy: false });
  });

  it('rejects a generation while the state is unknown (P1-P runtime-health)', async () => {
    runtime.handler = () => ({ body: { ...HEALTHY, installationState: 'unknown' } });
    expect(await eachform.runtimeHealth()).toMatchObject({
      reachable: false,
      reason: 'invalid_response',
    });
  });

  it('reports invalid bodies, error statuses, timeouts and missing config without throwing', async () => {
    runtime.handler = () => ({ body: { ...HEALTHY, secretKey: 'x' } });
    expect(await eachform.runtimeHealth()).toMatchObject({
      reachable: false,
      reason: 'invalid_response',
    });
    runtime.handler = () => ({ status: 503 });
    expect(await eachform.runtimeHealth()).toMatchObject({
      reachable: false,
      reason: 'http_status',
    });
    // The answer is held (1 s real time) while the 20 ms timeout passes on the manual clock.
    const reached = deferred();
    runtime.handler = () => {
      reached.resolve();
      return { body: HEALTHY, delayMs: 1000 };
    };
    const slow = eachform.runtimeHealth({ timeoutMs: 20 });
    await reached.promise;
    deadlines().advance(20);
    expect(await slow).toMatchObject({
      reachable: false,
      reason: 'timeout',
    });
    const offline = createEachformServer({ appId: 'app_1', environment: 'development' });
    expect(await offline.runtimeHealth()).toMatchObject({
      reachable: false,
      reason: 'not_configured',
    });
  });

  it('reports an unreachable runtime', async () => {
    await runtime.close();
    expect(await eachform.runtimeHealth()).toMatchObject({
      reachable: false,
      reason: 'unreachable',
    });
    runtime = await startFakeRuntime(() => ({ body: HEALTHY }), { health: 'handler' });
  });
});

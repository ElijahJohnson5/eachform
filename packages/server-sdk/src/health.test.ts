import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAdaptiveServer } from './server.ts';
import type { AdaptiveServer } from './server.ts';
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
let adaptive: AdaptiveServer;

beforeEach(async () => {
  runtime = await startFakeRuntime(() => ({ body: HEALTHY }), { health: 'handler' });
  adaptive = createAdaptiveServer({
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
    const report = await adaptive.runtimeHealth();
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
    expect(await adaptive.runtimeHealth()).toMatchObject({ reachable: true, healthy: false });
  });

  it('rejects a generation while the state is unknown (P1-P runtime-health)', async () => {
    runtime.handler = () => ({ body: { ...HEALTHY, installationState: 'unknown' } });
    expect(await adaptive.runtimeHealth()).toMatchObject({
      reachable: false,
      reason: 'invalid_response',
    });
  });

  it('reports invalid bodies, error statuses, timeouts and missing config without throwing', async () => {
    runtime.handler = () => ({ body: { ...HEALTHY, secretKey: 'x' } });
    expect(await adaptive.runtimeHealth()).toMatchObject({
      reachable: false,
      reason: 'invalid_response',
    });
    runtime.handler = () => ({ status: 503 });
    expect(await adaptive.runtimeHealth()).toMatchObject({
      reachable: false,
      reason: 'http_status',
    });
    runtime.handler = () => ({ body: HEALTHY, delayMs: 200 });
    expect(await adaptive.runtimeHealth({ timeoutMs: 20 })).toMatchObject({
      reachable: false,
      reason: 'timeout',
    });
    const offline = createAdaptiveServer({ appId: 'app_1', environment: 'development' });
    expect(await offline.runtimeHealth()).toMatchObject({
      reachable: false,
      reason: 'not_configured',
    });
  });

  it('reports an unreachable runtime', async () => {
    await runtime.close();
    expect(await adaptive.runtimeHealth()).toMatchObject({
      reachable: false,
      reason: 'unreachable',
    });
    runtime = await startFakeRuntime(() => ({ body: HEALTHY }), { health: 'handler' });
  });
});

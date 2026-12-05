// Guard rollout reports from the host (ADR-0021 as amended by E7-d) against a fake management API
// on loopback that behaves like the real route: it records a reportId once per environment,
// answers a replay 200, the same id with another body 409, and refuses another environment.
import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { EachformConfigError } from './errors.ts';
import { guardRolloutReporter, guardRolloutReporterFromEnv } from './guard-fleet-report.ts';
import type { GuardRolloutReport } from './guard-fleet-report.ts';

const BROKER = 'efm_sb_' + 'B'.repeat(43);
const PATH = '/api/v1/apps/shop/environments/development/guard-rollouts';

const recorded = new Map<string, string>();
const seen: { path: string; authorization: string | undefined; body: unknown }[] = [];
/** Statuses to answer before handling normally (a flaky network or a busy server). */
let failures: number[] = [];
let server: Server;
let url: string;

function reply(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(payload));
}

const make =
  (target: string, brokerToken = BROKER) =>
  () =>
    guardRolloutReporter({
      controlPlane: { url: target, brokerToken },
      app: 'shop',
      environment: 'dev',
    });

beforeAll(async () => {
  server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const body: unknown = JSON.parse(text);
      seen.push({ path: incoming.url ?? '', authorization: incoming.headers.authorization, body });
      const failure = failures.shift();
      if (failure !== undefined) return reply(response, failure, { message: 'busy' });
      if (incoming.headers.authorization !== `Bearer ${BROKER}`) {
        return reply(response, 401, { message: 'Unauthenticated.' });
      }
      if (incoming.url !== PATH)
        return reply(response, 404, { error: 'not_found', resource: 'app' });
      const id = String(Reflect.get(Object(body), 'reportId'));
      const earlier = recorded.get(id);
      if (earlier === undefined) {
        recorded.set(id, text);
        return reply(response, 201, { reportId: id, reportedBy: 'host' });
      }
      if (earlier === text) return reply(response, 200, { reportId: id, reportedBy: 'host' });
      return reply(response, 409, { message: 'This reportId was used for another report.' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  url = `http://127.0.0.1:${address.port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  recorded.clear();
  seen.length = 0;
  failures = [];
});

const step: GuardRolloutReport = {
  tenant: 'tenant-a',
  hook: 'job.complete.before',
  state: 'open',
  generation: 3,
  guards: [{ feature: 'installation-compliance', artifact: `sha256:${'c'.repeat(64)}` }],
  reportId: 'rollout-17:v4:open',
};

const reporter = (environment = 'development') =>
  guardRolloutReporter({
    controlPlane: { url, brokerToken: BROKER },
    app: 'shop',
    environment,
    sleep: async () => {},
  });

describe('guardRolloutReporter', () => {
  it('posts the committed step with the broker token and its reportId', async () => {
    const result = await reporter()(step);
    expect(result).toEqual({ ok: true, recorded: true, reportId: 'rollout-17:v4:open' });
    expect(seen).toEqual([
      {
        path: PATH,
        authorization: `Bearer ${BROKER}`,
        body: {
          tenant: 'tenant-a',
          hook: 'job.complete.before',
          state: 'open',
          generation: 3,
          guards: step.guards,
          reportId: 'rollout-17:v4:open',
        },
      },
    ]);
  });

  it('records a repeated report once (a restart re-sending the same step)', async () => {
    await reporter()(step);
    const again = await reporter()(step);
    expect(again).toEqual({ ok: true, recorded: false, reportId: step.reportId });
    expect(recorded.size).toBe(1);
  });

  it('retries a failed try with the same reportId, so management records it once', async () => {
    failures = [503, 502];
    const result = await reporter()(step);
    expect(result).toMatchObject({ ok: true, recorded: true });
    expect(seen.map((request) => Reflect.get(Object(request.body), 'reportId'))).toEqual([
      step.reportId,
      step.reportId,
      step.reportId,
    ]);
  });

  it('makes a fresh random reportId per report when none is given', async () => {
    const { reportId: _omitted, ...rest } = step;
    const first = await reporter()(rest);
    const second = await reporter()(rest);
    expect(first.reportId).toMatch(/^[0-9a-f]{32}$/u);
    expect(second.reportId).not.toBe(first.reportId);
  });

  it('never throws: a refusal is a result and is not retried', async () => {
    await reporter()(step);
    const reused = await reporter()({ ...step, generation: 4 });
    expect(reused).toEqual({ ok: false, detail: 'HTTP 409', reportId: step.reportId });
    const elsewhere = await reporter('staging')(step);
    expect(elsewhere).toEqual({ ok: false, detail: 'HTTP 404 not_found', reportId: step.reportId });
    expect(seen).toHaveLength(3);
    const down = guardRolloutReporter({
      controlPlane: { url: 'http://127.0.0.1:1', brokerToken: BROKER },
      app: 'shop',
      environment: 'development',
      attempts: 2,
      sleep: async () => {},
    });
    expect(await down(step)).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/^transport/u),
    });
    expect(await reporter()({ ...step, reportId: 'short' })).toEqual({
      ok: false,
      detail: 'invalid reportId',
      reportId: 'short',
    });
  });

  it('refuses plain http off loopback and a malformed token at construction', () => {
    expect(make('http://management.example')).toThrow(EachformConfigError);
    expect(make(url, 'not a token')).toThrow(EachformConfigError);
    expect(make('https://management.example')).not.toThrow();
  });

  it('is off without the four settings, and on with them', async () => {
    expect(guardRolloutReporterFromEnv({ EACHFORM_STUDIO_URL: url })).toBeUndefined();
    const fromEnv = guardRolloutReporterFromEnv({
      EACHFORM_STUDIO_URL: url,
      EACHFORM_STUDIO_BROKER_TOKEN: BROKER,
      EACHFORM_APP: 'shop',
      EACHFORM_ENVIRONMENT: 'development',
    });
    expect(await fromEnv?.(step)).toMatchObject({ ok: true, recorded: true });
  });
});

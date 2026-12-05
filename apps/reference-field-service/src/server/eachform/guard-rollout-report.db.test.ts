// Each committed rollout step is reported to the control plane (E1-c3): staged, refused
// (blocked, with why), activated and suspended, with a report id derived from the step's event
// so a re-send after a restart is recorded once; a failing control plane never fails a step.
import { createServer } from 'node:http';
import type { Server } from 'node:http';

import type { GuardRolloutReporter } from '@eachform/server';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { useSeededDatabase } from '../../test/db.ts';
import { fleet } from '../../test/eachform-env.ts';
import { getDb } from '../db/client.ts';
import { TENANTS } from '../db/seed-data.ts';
import { ENFORCED_HOOK } from './guard-enforcement.ts';
import { resend, rolloutReporter } from './guard-rollout-report.ts';
import { activate, attest, stage, suspend } from './guard-rollout.ts';

useSeededDatabase();

const R1 = [{ feature: 'installation-compliance', artifact: `sha256:${'11'.repeat(32)}` }];
const PATH = '/api/v1/apps/fieldservice/environments/development/guard-rollouts';

/** A stand-in for management: records reports once per id, 409 for a reused id. */
const control = {
  reports: [] as Record<string, unknown>[],
  seen: new Map<string, string>(),
  status: 0,
  headers: [] as (string | undefined)[],
};
let server: Server;
let reporter: GuardRolloutReporter | undefined;
let TARGET: {
  tenant: string;
  hook: string;
  operator: string;
  reporter: GuardRolloutReporter | undefined;
};

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    request.on('end', () => {
      control.headers.push(request.headers.authorization);
      if (request.url !== PATH || request.method !== 'POST') {
        response.writeHead(404).end();
        return;
      }
      if (control.status !== 0) {
        response.writeHead(control.status).end();
        return;
      }
      const parsed: unknown = JSON.parse(body);
      const report: Record<string, unknown> =
        typeof parsed === 'object' && parsed !== null ? { ...parsed } : {};
      const id = String(report['reportId']);
      const before = control.seen.get(id);
      const status = before === undefined ? 201 : before === body ? 200 : 409;
      if (before === undefined) {
        control.seen.set(id, body);
        control.reports.push(report);
      }
      response.writeHead(status, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  // The app's settings as a deployment would have them; the app and environment default to
  // the ones the app runs as.
  reporter = rolloutReporter({
    EACHFORM_STUDIO_URL: `http://127.0.0.1:${port}`,
    EACHFORM_STUDIO_BROKER_TOKEN: 'efb_test-broker-token',
  });
  TARGET = { tenant: 'tenant-a', hook: ENFORCED_HOOK, operator: 'test', reporter };
});

afterEach(() => {
  control.reports = [];
  control.seen.clear();
  control.status = 0;
  control.headers = [];
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function serve(generation: number): void {
  for (const member of [fleet.a, fleet.b]) {
    member.generation = generation;
    member.attestation.guards = () => R1;
  }
}

describe('guard rollout reporting', () => {
  it('reports every committed step with an id derived from its event', async () => {
    const db = getDb();
    serve(3);
    const staged = await stage(db, TARGET, { generation: 3, guards: R1 });
    expect(staged.lines.at(-1)).toBe('reported staging (generation 3) to the Console');
    const refused = await activate(db, TARGET);
    expect(refused).toMatchObject({ ok: false, state: 'blocked' });
    expect(refused.lines.at(-1)).toBe('reported blocked (generation 3) to the Console');
    await attest(db, TARGET);
    expect((await activate(db, TARGET)).lines.at(-1)).toBe(
      'reported open (generation 3) to the Console',
    );
    await suspend(db, TARGET, 'incident 9');

    expect(control.headers.every((h) => h === 'Bearer efb_test-broker-token')).toBe(true);
    expect(control.reports).toEqual([
      expect.objectContaining({ tenant: 'tenant-a', hook: ENFORCED_HOOK, state: 'staging' }),
      expect.objectContaining({
        state: 'blocked',
        generation: 3,
        guards: R1,
        message: expect.stringContaining('activation of generation 3 refused'),
      }),
      expect.objectContaining({ state: 'open', generation: 3, guards: R1 }),
      expect.objectContaining({
        state: 'suspended',
        generation: 3,
        message: 'suspended: incident 9',
      }),
    ]);
    expect(control.reports[0]).not.toHaveProperty('message');
    const ids = control.reports.map((report) => String(report['reportId']));
    for (const id of ids) expect(id).toMatch(/^rollout:\d+:[0-9a-f]{32}$/);
    expect(new Set(ids).size).toBe(4);
  });

  it('re-sends the latest step under the same id, recorded once', async () => {
    const db = getDb();
    await suspend(db, TARGET, 'incident 10');
    expect(await resend(db, TENANTS.acme.id, TARGET, reporter)).toEqual({
      ok: true,
      line: 'reported suspended (generation 0) to the Console, already recorded',
    });
    expect(control.reports).toHaveLength(1);
    expect(control.seen.size).toBe(1);
  });

  it('keeps a step committed when the control plane refuses or is down', async () => {
    const db = getDb();
    control.status = 403;
    const result = await suspend(db, TARGET, 'incident 11');
    expect(result.ok).toBe(true);
    expect(result.state).toBe('suspended');
    expect(result.lines.at(-1)).toBe(
      'not reported to the Console (HTTP 403); the step is committed: send it again with `guard-rollout report`',
    );
    control.status = 0;
    expect(await resend(db, TENANTS.acme.id, TARGET, reporter)).toEqual({
      ok: true,
      line: 'reported suspended (generation 0) to the Console',
    });
    expect(await resend(db, TENANTS.acme.id, TARGET, undefined)).toMatchObject({ ok: false });
  });
});

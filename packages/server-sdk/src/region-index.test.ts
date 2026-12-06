// ADR-0031: a region render skips the runtime when the signed installation index proves the
// tenant has no feature UI in the region, and asks it otherwise (and without a usable index).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  createTestSigningAuthority,
  startFakeRuntime,
  testInstallationIndex,
} from './fake-runtime.ts';
import type { FakeRuntime, TestSigningAuthority } from './fake-runtime.ts';
import { createEachformServer } from './index.ts';
import type { EachformServer } from './index.ts';

const APP = 'fieldservice';
const ENVIRONMENT = { id: '0193a5b0-7e1c-7cc2-8b1a-6f0e5d4c3b2a', name: 'production' };
const REGION = 'job.details.main';
const NOON = Date.parse('2026-12-03T12:00:00Z');
const JobRef = z.strictObject({ jobId: z.string().max(64) });
const tenant = (tenantId: string) => ({ tenantId, actor: { id: 'user_1', roles: ['admin'] } });

let authority: TestSigningAuthority;
let runtime: FakeRuntime;
const servers: EachformServer[] = [];

beforeAll(async () => {
  authority = createTestSigningAuthority({ notBefore: '2026-12-01T00:00:00Z' });
  runtime = await startFakeRuntime({ generation: 5 });
  runtime.installationIndex = authority.signIndex(
    testInstallationIndex({
      app: APP,
      environment: ENVIRONMENT,
      generation: 5,
      slots: { 'tenant-a': [REGION] },
      issuedAt: '2026-12-03T00:00:00Z',
      notAfter: '2026-12-04T00:00:00Z',
    }),
  );
}, 120_000);

afterAll(async () => {
  for (const server of servers) server.close();
  await runtime.close();
});

function serverWith(withIndex: boolean): EachformServer {
  const eachform = createEachformServer({
    appId: APP,
    environment: ENVIRONMENT.name,
    runtime: { ...runtime.config, warmUp: false },
    ...(withIndex
      ? {
          installationIndex: {
            trustRoot: authority.trustRoot,
            environmentId: ENVIRONMENT.id,
            refreshIntervalMs: 0,
            clock: () => NOON,
          },
        }
      : {}),
  });
  eachform.block('jobSummary', {
    version: '1.0.0',
    description: 'The summary card.',
    label: 'Summary',
    props: JobRef,
  });
  eachform.region(REGION, {
    version: '1.0.0',
    description: 'Main column of the job page.',
    label: 'The job page',
    context: JobRef,
    blocks: ['jobSummary'],
  });
  servers.push(eachform);
  return eachform;
}

const slotCalls = () => runtime.requests.filter((r) => r.path === '/v1/resolve-slot').length;

describe('region rendering and the installation index', () => {
  it('skips the runtime for a tenant the index proves has no layout', async () => {
    const eachform = serverWith(true);
    await eachform.refreshInstallationIndex();
    const before = slotCalls();
    const result = await eachform.resolveRegion(tenant('tenant-b'), {
      region: REGION,
      context: { jobId: 'job_1' },
    });
    expect(result).toMatchObject({ status: 'default', reason: 'no_replacement' });
    expect(slotCalls()).toBe(before);
  });

  it('asks the runtime for a tenant with UI in the region, and without an index', async () => {
    const indexed = serverWith(true);
    await indexed.refreshInstallationIndex();
    const before = slotCalls();
    await indexed.resolveRegion(tenant('tenant-a'), { region: REGION, context: { jobId: 'j' } });
    expect(slotCalls()).toBe(before + 1);
    const plain = serverWith(false);
    await plain.resolveRegion(tenant('tenant-b'), { region: REGION, context: { jobId: 'j' } });
    expect(slotCalls()).toBe(before + 2);
  });
});

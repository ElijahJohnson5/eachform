import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import { EachformConfigError } from './errors.ts';
import {
  experimentalBlock,
  experimentalRegion,
  experimentalResolveRegion,
  regionBlocks,
} from './regions-experimental.ts';
import type { RegionLayout } from './regions-experimental.ts';
import { createEachformServer } from './server.ts';
import type { EachformServer } from './server.ts';
import {
  TENANT_A,
  TEST_KEY_ID,
  TEST_SECRET_HEX,
  captureLogger,
  startFakeRuntime,
} from './testing.ts';
import type { CapturingLogger, FakeRuntime, RecordedRequest } from './testing.ts';

const JobRef = z.strictObject({ jobId: z.string().max(64) });
const REGION = 'job.details.main';
const WORKBENCH: RegionLayout = {
  rows: [
    { cells: [{ block: 'jobChecklist' }, { panel: 'equipment' }] },
    { cells: [{ block: 'jobPhotos' }] },
  ],
};

const TREE = {
  protocol: 1,
  data: { job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } } },
  root: { type: 'text', value: { bind: 'data.job.status' } },
};

function panel(feature: string, panelId = 'equipment') {
  return {
    feature,
    panelId,
    tree: TREE,
    data: { job: { resource: 'jobs.get', input: { jobId: 'job_1' } } },
  };
}

let runtime: FakeRuntime;
let capture: CapturingLogger;
let eachform: EachformServer;
let allowed: boolean;
let served: unknown[];

function respond(request: RecordedRequest) {
  const sent: { context: { traceId: string } } = JSON.parse(request.body.toString('utf8'));
  return { body: { generation: 1, traceId: sent.context.traceId, panels: served } };
}

function build(): EachformServer {
  const server = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    runtime: { url: runtime.url, keyId: TEST_KEY_ID, secret: TEST_SECRET_HEX },
    resolveContext: () => TENANT_A,
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    logger: capture.logger,
    slotRoute: { allowedOrigins: ['http://app.test'] },
  });
  server.resource('jobs.get', {
    version: '1.0.0',
    description: 'One job by id.',
    input: JobRef,
    output: z.strictObject({ id: z.string(), status: z.string() }),
    permissions: ['jobs.read'],
    authorize: () => allowed,
    resolve: ({ input }) => ({ id: input.jobId, status: 'in_progress' }),
  });
  for (const block of ['jobSummary', 'jobChecklist', 'jobPhotos']) {
    experimentalBlock(server, block, { version: '1.0.0', description: block, props: JobRef });
  }
  experimentalRegion(server, REGION, {
    version: '1.0.0',
    description: 'Main column of the job page.',
    context: JobRef,
    modes: ['replace'],
    blocks: ['jobSummary', 'jobChecklist', 'jobPhotos'],
    permissions: ['jobs.read'],
    resources: ['jobs.get'],
    replacements: {
      'job-workbench': WORKBENCH,
      'photo-review': { rows: [{ cells: [{ block: 'jobPhotos' }] }] },
    },
  });
  return server;
}

const resolve = (context: unknown = TENANT_A, regionContext: Record<string, unknown> = {}) =>
  experimentalResolveRegion(eachform, context, {
    region: REGION,
    context: { jobId: 'job_1', ...regionContext },
  });

beforeEach(async () => {
  capture = captureLogger();
  allowed = true;
  served = [];
  runtime = await startFakeRuntime(respond);
  eachform = build();
});

afterEach(async () => {
  await runtime.close();
});

describe('registration', () => {
  it('exports the region as a slot and the blocks as components, nothing more', () => {
    const { bundle } = eachform.exportContract();
    expect(Object.keys(bundle.slots)).toEqual([REGION]);
    expect(Object.keys(bundle.components).toSorted()).toEqual([
      'jobChecklist',
      'jobPhotos',
      'jobSummary',
    ]);
    expect(JSON.stringify(bundle)).not.toContain('job-workbench');
    expect(JSON.stringify(bundle)).not.toContain('replace');
  });

  it('refuses blocks and layouts that do not fit the region', () => {
    const base = {
      version: '1.0.0',
      description: 'x',
      context: JobRef,
      modes: ['replace'] as const,
      permissions: ['jobs.read'],
    };
    const attempt = (name: string, extra: Record<string, unknown>) => () =>
      experimentalRegion(eachform, name, { ...base, blocks: ['jobSummary'], ...extra });
    expect(attempt('a.one', { blocks: ['jobMissing'] })).toThrow(/not registered/);
    expect(attempt('a.two', { blocks: ['jobSummary', 'jobSummary'] })).toThrow(/twice/);
    expect(attempt('a.three', { modes: ['append'] })).toThrow(/modes/);
    expect(
      attempt('a.four', { replacements: { x: { rows: [{ cells: [{ block: 'jobPhotos' }] }] } } }),
    ).toThrow(/not a block of this region/);
    expect(
      attempt('a.five', {
        replacements: { x: { rows: [{ cells: [{ panel: 'p' }, { panel: 'p' }] }] } },
      }),
    ).toThrow(/placed twice/);
    expect(
      attempt('a.six', {
        replacements: {
          x: { rows: [{ cells: [{ block: 'jobSummary', props: { jobId: 'b' } }] }] },
        },
      }),
    ).toThrow(/exactly one of block or panel/);
    expect(attempt('a.seven', { replacements: { Bad_Id: { rows: [] } } })).toThrow(/feature id/);
    expect(
      attempt('a.eight', {
        replacements: {
          x: { rows: [{ cells: [1, 2, 3, 4].map(() => ({ block: 'jobSummary' })) }] },
        },
      }),
    ).toThrow(/1-3 cells/);
    for (const name of ['a.one', 'a.two', 'a.three', 'a.four', 'a.five', 'a.six', 'a.eight']) {
      expect(Object.keys(eachform.exportContract().bundle.slots)).not.toContain(name);
    }
  });

  it('refuses a block whose props are not the region context', () => {
    experimentalBlock(eachform, 'jobWide', {
      version: '1.0.0',
      description: 'Takes more than a job reference.',
      props: z.strictObject({ jobId: z.string().max(64), customerId: z.string() }),
    });
    expect(() =>
      experimentalRegion(eachform, 'b.one', {
        version: '1.0.0',
        description: 'x',
        context: JobRef,
        modes: ['replace'],
        blocks: ['jobWide'],
      }),
    ).toThrow(EachformConfigError);
    expect(() =>
      experimentalBlock(eachform, 'job.dotted', {
        version: '1.0.0',
        description: 'x',
        props: JobRef,
      }),
    ).toThrow(/component name/);
  });
});

describe('resolution', () => {
  it('is the default when nothing occupies the region', async () => {
    expect(await resolve()).toEqual({
      status: 'default',
      region: REGION,
      reason: 'no_replacement',
    });
  });

  it('replaces the region for the occupying feature with its layout and served panel', async () => {
    served = [panel('job-workbench')];
    const result = await resolve();
    expect(result).toMatchObject({
      status: 'replaced',
      feature: 'job-workbench',
      layout: WORKBENCH,
      blocks: ['jobChecklist', 'jobPhotos'],
    });
    if (result.status !== 'replaced') throw new Error('unreachable');
    expect(result.panels).toHaveLength(1);
    expect(result.panels[0]?.data).toEqual({ job: { id: 'job_1', status: 'in_progress' } });
    // The runtime got the region context and trusted identity only.
    const sent = JSON.parse(runtime.requests.at(-1)?.body.toString('utf8') ?? '{}');
    expect(sent.slot).toBe(REGION);
    expect(sent.slotContext).toEqual({ jobId: 'job_1' });
  });

  it('ignores features without a trusted layout', async () => {
    served = [panel('installation-compliance', 'inspection-panel')];
    expect(await resolve()).toMatchObject({ status: 'default', reason: 'no_replacement' });
    expect(capture.events.map((e) => e.event)).toContain('eachform.region.ignored_features');
  });

  it('applies neither replacement when two occupy the region (exclusive occupancy)', async () => {
    served = [panel('job-workbench'), panel('photo-review', 'photos')];
    expect(await resolve()).toMatchObject({ status: 'default', reason: 'conflict' });
    const conflict = capture.events.find((e) => e.event === 'eachform.region.conflict');
    expect(conflict?.level).toBe('warn');
    expect(conflict?.fields['features']).toBe('job-workbench photo-review');
  });

  it('is the default when the host withholds a placed panel (a denied actor)', async () => {
    allowed = false;
    served = [panel('job-workbench')];
    const result = await resolve();
    expect(result).toMatchObject({ status: 'default', reason: 'withheld' });
    expect(JSON.stringify(result)).not.toContain('in_progress');
  });

  it('is the default when the runtime does not answer or is an impostor', async () => {
    served = [panel('job-workbench')];
    runtime.handler = () => ({ status: 503, body: { error: 'unavailable' } });
    const down = await resolve();
    expect(down).toMatchObject({ status: 'default', reason: 'unavailable' });
    expect(down.status === 'default' ? down.diagnosticId : undefined).toMatch(/.+/);
    runtime.handler = (request) => ({ ...respond(request), sign: false });
    expect(await resolve()).toMatchObject({ status: 'default', reason: 'unavailable' });
  });

  it('is the default for a bad context or no signed-in user, without a runtime call', async () => {
    served = [panel('job-workbench')];
    expect(await resolve(TENANT_A, { extra: 1 })).toMatchObject({ reason: 'bad_context' });
    expect(await resolve(null)).toMatchObject({ reason: 'signed_out' });
    expect(runtime.requests).toHaveLength(0);
  });

  it('throws for a region the host never registered', async () => {
    await expect(
      experimentalResolveRegion(eachform, TENANT_A satisfies TrustedContext, {
        region: 'nope.region',
        context: {},
      }),
    ).rejects.toThrow(/not registered/);
  });
});

describe('regionBlocks', () => {
  it('builds only the placed blocks; nothing for the default', async () => {
    served = [panel('job-workbench')];
    const summary = vi.fn<() => string>(() => 'summary');
    const factories = {
      jobSummary: summary,
      jobChecklist: () => 'checklist',
      jobPhotos: () => 'photos',
    };
    expect(regionBlocks(await resolve(), factories)).toEqual({
      jobChecklist: 'checklist',
      jobPhotos: 'photos',
    });
    expect(summary).not.toHaveBeenCalled();
    served = [];
    expect(regionBlocks(await resolve(), factories)).toEqual({});
  });
});

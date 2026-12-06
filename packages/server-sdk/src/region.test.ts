// Replaceable regions (ADR-0031): registration (contract and catalog), and resolution of the
// tenant's signed layout through the slot pipeline with a clean default for everything else.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import { EachformConfigError } from './errors.ts';
import { regionBlocks } from './region-resolve.ts';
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
const BLOCKS = ['jobSummary', 'jobChecklist', 'jobPhotos'];

/** Checklist with the job's status beside it, then the photos; the summary hidden. */
const LAYOUT = {
  protocol: 1,
  data: { job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } } },
  root: {
    type: 'stack',
    children: [
      {
        type: 'columns',
        children: [
          { type: 'hostBlock', block: 'jobChecklist' },
          { type: 'text', value: { bind: 'data.job.status' } },
        ],
      },
      { type: 'hostBlock', block: 'jobPhotos' },
    ],
  },
};

function panel(feature = 'job-workbench', tree: unknown = LAYOUT, panelId = 'job-details-main') {
  return {
    feature,
    panelId,
    tree,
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
  for (const [block, label] of [
    ['jobSummary', 'Summary'],
    ['jobChecklist', 'Inspection'],
    ['jobPhotos', 'Photos'],
  ] as const) {
    server.block(block, { version: '1.0.0', description: `${label} card.`, label, props: JobRef });
  }
  server.region(REGION, {
    version: '1.0.0',
    description: 'Main column of the job page.',
    label: 'The job page',
    context: JobRef,
    blocks: BLOCKS,
    permissions: ['jobs.read'],
    resources: ['jobs.get'],
    accessClasses: {
      'job-anchored': {
        description: 'Records about this job.',
        anchor: { entity: 'job', context: 'jobId' },
        operations: ['list', 'read'],
        authorize: () => true,
      },
    },
    catalog: { authorable: true },
  });
  return server;
}

const resolve = (context: unknown = TENANT_A, regionContext: Record<string, unknown> = {}) =>
  eachform.resolveRegion(context, {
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
  eachform.close();
  await runtime.close();
});

describe('registration', () => {
  it('exports the region with its blocks in the contract', () => {
    const { bundle } = eachform.exportContract();
    expect(bundle.slots[REGION]?.region).toEqual({ modes: ['replace'], blocks: BLOCKS });
    expect(Object.keys(bundle.components).toSorted()).toEqual(BLOCKS.toSorted());
    expect(JSON.stringify(bundle)).not.toContain('job-anchored');
  });

  it('describes its blocks apart from the components a host maps (doctor)', () => {
    expect(eachform.describe().registrations.blocks).toEqual(BLOCKS.toSorted());
  });

  it('describes the region, its blocks and access classes in the catalog', () => {
    const { catalog } = eachform.exportCatalog();
    const region = catalog.capabilities[`slot:${REGION}`];
    expect(region).toMatchObject({ authorable: true, label: 'The job page' });
    expect(region?.relationships).toEqual(
      expect.arrayContaining(
        BLOCKS.map((block) => ({ type: 'places', target: `component:${block}` })),
      ),
    );
    expect(catalog.capabilities['component:jobChecklist']).toMatchObject({
      label: 'Inspection',
      authorable: false,
    });
    expect(catalog.storage?.surfaces[REGION]?.accessClasses['job-anchored']?.operations).toEqual([
      'list',
      'read',
    ]);
    expect(catalog.renderer.nodes).toEqual(expect.arrayContaining(['hostBlock', 'columns']));
    expect(catalog.renderer.pageNodes).not.toContain('hostBlock');
  });

  it('refuses regions that do not fit their blocks', () => {
    const base = {
      version: '1.0.0',
      description: 'x',
      label: 'X',
      context: JobRef,
      permissions: ['jobs.read'],
    };
    const attempt = (name: string, extra: Record<string, unknown>) => () =>
      eachform.region(name, { ...base, blocks: ['jobSummary'], ...extra });
    expect(attempt('a.one', { blocks: ['jobMissing'] })).toThrow(/not registered/);
    expect(attempt('a.two', { blocks: ['jobSummary', 'jobSummary'] })).toThrow(/twice/);
    expect(attempt('a.three', { modes: ['append'] })).toThrow(/modes/);
    expect(attempt('a.four', { timeoutMs: 10 })).toThrow(/timeoutMs/);
    expect(
      attempt('a.five', {
        accessClasses: {
          'job-anchored': {
            description: 'x',
            anchor: { entity: 'job', context: 'jobId' },
            operations: ['list', 'create'],
            authorize: () => true,
          },
        },
      }),
    ).toThrow(/only lists and reads/);
    for (const name of ['a.one', 'a.two', 'a.three', 'a.four', 'a.five']) {
      expect(Object.keys(eachform.exportContract().bundle.slots)).not.toContain(name);
    }
  });

  it('refuses a block whose props are not the region context, or without a label', () => {
    eachform.block('jobWide', {
      version: '1.0.0',
      description: 'Takes more than a job reference.',
      label: 'Wide',
      props: z.strictObject({ jobId: z.string().max(64), customerId: z.string() }),
    });
    expect(() =>
      eachform.region('b.one', {
        version: '1.0.0',
        description: 'x',
        label: 'X',
        context: JobRef,
        blocks: ['jobWide'],
      }),
    ).toThrow(EachformConfigError);
    expect(() =>
      eachform.block('job.dotted', {
        version: '1.0.0',
        description: 'x',
        label: 'X',
        props: JobRef,
      }),
    ).toThrow(/component name/);
  });
});

describe('resolution', () => {
  it('is the default, with the blocks in order, when nothing lays out the region', async () => {
    expect(await resolve()).toEqual({
      status: 'default',
      region: REGION,
      reason: 'no_replacement',
      blocks: BLOCKS,
    });
  });

  it("serves the tenant's signed layout with its data and the blocks it places", async () => {
    served = [panel()];
    const result = await resolve();
    expect(result).toMatchObject({
      status: 'replaced',
      feature: 'job-workbench',
      blocks: ['jobChecklist', 'jobPhotos'],
    });
    if (result.status !== 'replaced') throw new Error('unreachable');
    expect(result.panel.data).toEqual({ job: { id: 'job_1', status: 'in_progress' } });
    const sent = JSON.parse(runtime.requests.at(-1)?.body.toString('utf8') ?? '{}');
    expect(sent.slot).toBe(REGION);
    expect(sent.slotContext).toEqual({ jobId: 'job_1' });
  });

  it('refuses a layout with a block the region does not offer, whatever the runtime says', async () => {
    const tree = structuredClone(LAYOUT);
    tree.root.children[1] = { type: 'hostBlock', block: 'customerNotes' };
    served = [panel('job-workbench', tree)];
    expect(await resolve()).toMatchObject({ status: 'default', reason: 'withheld' });
    expect(capture.events.map((e) => e.event)).toContain('eachform.region.refused');
  });

  it('applies no layout when two features lay out the region', async () => {
    served = [panel('job-workbench'), panel('photo-review')];
    expect(await resolve()).toMatchObject({ status: 'default', reason: 'conflict' });
    const conflict = capture.events.find((e) => e.event === 'eachform.region.conflict');
    expect(conflict?.fields['features']).toBe('job-workbench photo-review');
  });

  it('is the default, with none of the data, for an actor the host refuses', async () => {
    allowed = false;
    served = [panel()];
    const result = await resolve();
    expect(result).toMatchObject({ status: 'default', reason: 'withheld' });
    expect(JSON.stringify(result)).not.toContain('in_progress');
  });

  it('is the default when the runtime is down, an impostor or slower than the region allows', async () => {
    served = [panel()];
    runtime.handler = () => ({ status: 503, body: { error: 'unavailable' } });
    const down = await resolve();
    expect(down).toMatchObject({ status: 'default', reason: 'unavailable' });
    expect(down.status === 'default' ? down.diagnosticId : undefined).toMatch(/.+/);
    runtime.handler = (request) => ({ ...respond(request), sign: false });
    expect(await resolve()).toMatchObject({ status: 'default', reason: 'unavailable' });
    runtime.handler = (request) => ({ ...respond(request), delayMs: 2000 });
    const started = performance.now();
    expect(await resolve()).toMatchObject({ status: 'default', reason: 'unavailable' });
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('is the default for a bad context or no signed-in user, without a runtime call', async () => {
    served = [panel()];
    expect(await resolve(TENANT_A, { extra: 1 })).toMatchObject({ reason: 'bad_context' });
    expect(await resolve(null)).toMatchObject({ reason: 'signed_out' });
    expect(runtime.requests).toHaveLength(0);
  });

  it('throws for a region the host never registered', async () => {
    await expect(
      eachform.resolveRegion(TENANT_A satisfies TrustedContext, { region: 'nope', context: {} }),
    ).rejects.toThrow(/not registered/);
  });
});

describe('regionBlocks', () => {
  it('keeps only the blocks a resolution shows', async () => {
    const elements = { jobSummary: 'summary', jobChecklist: 'checklist', jobPhotos: 'photos' };
    served = [panel()];
    expect(regionBlocks(await resolve(), elements)).toEqual({
      jobChecklist: 'checklist',
      jobPhotos: 'photos',
    });
    served = [];
    expect(regionBlocks(await resolve(), elements)).toEqual(elements);
  });
});

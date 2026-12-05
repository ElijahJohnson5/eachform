/**
 * Aggregate queries on pages (ADR-0036): the counts and sums a summary shows are computed over
 * exactly the records the same query would list for the same actor (the access class's `list`
 * authorization, then `read` per stored anchor). A record the actor may not read never changes a
 * number, grouped or not; another tenant sees nothing; a failing host drops the page; scans are
 * bounded and say when they stopped early.
 */

import { validateValue } from '@eachform/protocol';
import type {
  AggregateResult,
  CollectionDefinition,
  FeatureStorage,
  UiTree,
} from '@eachform/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import { startFakeRuntime } from './fake-runtime.ts';
import type { FakeInstalledPanel, FakePage, FakeRuntime } from './fake-runtime.ts';
import { AGGREGATE_ANCHOR_LIMIT, AGGREGATE_SCAN_LIMIT } from './panel-aggregates.ts';
import type { AccessAuthorizeArgs } from './registry.ts';
import { createEachformServer, featureStorage } from './server.ts';
import type { EachformServer } from './server.ts';
import { memoryStore } from './storage/memory.ts';
import { captureLogger } from './testing.ts';
import type { CapturingLogger } from './testing.ts';

const FEATURE = 'jobs-extras';

const QUOTES: CollectionDefinition = {
  version: 1,
  record: {
    type: 'object',
    additionalProperties: false,
    required: ['jobId', 'status'],
    properties: {
      jobId: { type: 'string', maxLength: 128 },
      status: { type: 'string', enum: ['open', 'won', 'lost'] },
      amountCents: { type: 'integer', minimum: 0 },
    },
  },
  indexes: ['jobId', 'status'],
  maxRecordBytes: 2048,
  maxRecordsPerTenant: 5000,
  access: { class: 'job-anchored', anchor: 'jobId' },
};
const STORAGE: FeatureStorage = { protocol: 1, collections: { quotes: QUOTES } };

const MEASURES = {
  all: { op: 'count' },
  open: { op: 'count', where: { status: 'open' } },
  openValue: { op: 'sum', field: 'amountCents', where: { status: 'open' } },
  byStatus: { op: 'count', groupBy: 'status' },
  valueByJob: { op: 'sum', field: 'amountCents', groupBy: 'jobId', top: 2 },
} as const;

/** The summary, and the list of the same records (same query, no `where`). */
const SUMMARY_TREE: UiTree = {
  protocol: 1,
  data: {
    glance: { query: { collection: 'quotes', aggregate: MEASURES } },
    rows: { query: { collection: 'quotes', limit: 50 } },
  },
  root: {
    type: 'stack',
    children: [
      {
        type: 'summary',
        source: 'glance',
        tiles: [
          { measure: 'all', label: 'Quotes' },
          { measure: 'open', label: 'Open' },
          { measure: 'openValue', label: 'Open value', format: 'money', currency: 'USD' },
        ],
        groups: [
          { measure: 'byStatus', label: 'By status' },
          { measure: 'valueByJob', label: 'Value by job', format: 'money', currency: 'USD' },
        ],
      },
      {
        type: 'list',
        items: { bind: 'data.rows.items' },
        item: { type: 'text', value: { bind: 'item.body.status' } },
      },
    ],
  },
};

/** The same summary for one job (the route's), which filters on the anchor. */
const JOB_TREE: UiTree = {
  protocol: 1,
  data: {
    glance: {
      query: {
        collection: 'quotes',
        where: { jobId: { bind: 'slot.jobId' } },
        aggregate: { all: { op: 'count' } },
      },
    },
  },
  root: { type: 'summary', source: 'glance', tiles: [{ measure: 'all', label: 'Quotes' }] },
};

/** Only the measures, nothing else that reads (so the host calls are the aggregate's own). */
const GLANCE_TREE: UiTree = {
  protocol: 1,
  data: { glance: SUMMARY_TREE.data['glance'] ?? { query: { collection: 'quotes' } } },
  root: { type: 'summary', source: 'glance', tiles: [{ measure: 'all', label: 'Quotes' }] },
};

function installed(panelId: string, tree: UiTree): FakeInstalledPanel {
  return {
    feature: FEATURE,
    panelId,
    tree,
    storage: STORAGE,
    grantedCollections: ['quotes'],
    collectionOperations: { quotes: ['read', 'list'] },
  };
}

const PAGES: readonly FakePage[] = [
  { slug: 'summary', title: 'Summary', panel: installed('summary', SUMMARY_TREE) },
  { slug: 'job', title: 'Job', panel: installed('job', JOB_TREE) },
  { slug: 'glance', title: 'Glance', panel: installed('glance', GLANCE_TREE) },
];

const SUPERVISOR: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'u_s', roles: ['supervisor'] },
};
const TECHNICIAN: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'u_t', roles: ['technician'] },
};
const OTHER_TENANT: TrustedContext = {
  tenantId: 'tenant-b',
  actor: { id: 'u_b', roles: ['supervisor'] },
};

/** Host rules: technicians read job_1 only; supervisors read every job of tenant A. */
function canAccessJob(args: AccessAuthorizeArgs): boolean {
  if (args.tenantId !== 'tenant-a') return false;
  if (args.anchor === null) return args.operation === 'list';
  if (args.actor.roles.includes('supervisor')) return true;
  return args.anchor === 'job_1';
}

let runtime: FakeRuntime;
let capture: CapturingLogger;
let session: TrustedContext;
let authorize: Mock<(args: AccessAuthorizeArgs) => unknown>;
let eachform: EachformServer;
let serial = 0;

beforeAll(async () => {
  runtime = await startFakeRuntime();
});

afterAll(async () => {
  await runtime.close();
});

beforeEach(() => {
  runtime.reset();
  runtime.pages = () => PAGES;
  capture = captureLogger();
  session = SUPERVISOR;
  authorize = vi.fn<(args: AccessAuthorizeArgs) => unknown>(canAccessJob);
  eachform = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    runtime: runtime.config,
    resolveContext: () => session,
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    logger: capture.logger,
    slotRoute: { allowedOrigins: ['http://app.test'] },
    storage: memoryStore(),
  });
  eachform.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'A feature page under /custom/<slug>.',
    context: z.strictObject({ jobId: z.string().min(1).max(128).optional() }),
    permissions: ['jobs.read'],
    accessClasses: {
      'job-anchored': {
        description: 'Records about a job follow the job.',
        anchor: { entity: 'job', context: 'jobId' },
        operations: ['read', 'list'],
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
        authorize: (args) => authorize(args) as boolean,
      },
    },
    authorize: () => true,
  });
});

/** Writes quotes straight into tenant `tenantId`'s storage. */
async function seed(
  quotes: readonly { jobId: string; status: string; amountCents?: number }[],
  context: TrustedContext = SUPERVISOR,
): Promise<void> {
  const store = featureStorage(eachform)?.featureStore(context, { id: FEATURE, storage: STORAGE });
  if (!store) throw new Error('no storage');
  for (const quote of quotes) {
    serial += 1;
    // oxlint-disable-next-line no-await-in-loop -- creation order is part of the fixture
    await store.collection('quotes').create(`q${serial}`, quote);
  }
}

async function open(
  slug: string,
  pageContext: Record<string, unknown> = {},
): Promise<{ glance: AggregateResult; rows: number } | undefined> {
  const result = await eachform.resolvePage(session, { surface: 'custom.page', slug, pageContext });
  if (result.status !== 'ok') return undefined;
  validateValue('page-response', { page: result.page });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked by validateValue
  const data = result.page.panel.data as unknown as {
    glance: AggregateResult;
    rows?: { items: unknown[] };
  };
  return { glance: data.glance, rows: data.rows?.items.length ?? 0 };
}

const FIXTURE = [
  { jobId: 'job_1', status: 'open', amountCents: 120_000 },
  { jobId: 'job_1', status: 'won', amountCents: 80_000 },
  { jobId: 'job_2', status: 'open', amountCents: 300_000 },
  { jobId: 'job_2', status: 'lost', amountCents: 10_000 },
  { jobId: 'job_3', status: 'open' },
];

describe('summary numbers under the list access filter', () => {
  it('counts and sums what the actor may read, grouped too', async () => {
    await seed(FIXTURE);
    const all = await open('summary');
    expect(all?.glance).toEqual({
      measures: {
        all: { value: 5 },
        open: { value: 3 },
        openValue: { value: 420_000 },
        byStatus: {
          value: 5,
          groups: [
            { key: 'open', value: 3 },
            { key: 'lost', value: 1 },
            { key: 'won', value: 1 },
          ],
          otherGroups: 0,
          otherValue: 0,
        },
        valueByJob: {
          value: 510_000,
          groups: [
            { key: 'job_2', value: 310_000 },
            { key: 'job_1', value: 200_000 },
          ],
          // job_3's quote has no amount: it adds nothing, so job_3 is no group.
          otherGroups: 0,
          otherValue: 0,
        },
      },
      truncated: false,
    });
    expect(all?.rows).toBe(5);

    session = TECHNICIAN;
    const mine = await open('summary');
    expect(mine?.glance.measures).toEqual({
      all: { value: 2 },
      open: { value: 1 },
      openValue: { value: 120_000 },
      byStatus: {
        value: 2,
        groups: [
          { key: 'open', value: 1 },
          { key: 'won', value: 1 },
        ],
        otherGroups: 0,
        otherValue: 0,
      },
      valueByJob: {
        value: 200_000,
        groups: [{ key: 'job_1', value: 200_000 }],
        otherGroups: 0,
        otherValue: 0,
      },
    });
    // Exactly what the list of the same query shows the same actor.
    expect(mine?.glance.measures['all']?.value).toBe(mine?.rows);
  });

  it('never changes a number for a record the actor may not read', async () => {
    await seed(FIXTURE);
    session = TECHNICIAN;
    const before = await open('summary');
    // Many more quotes on a job the technician may not read, in every status and amount.
    await seed(
      Array.from({ length: 30 }, (_, index) => ({
        jobId: index % 2 === 0 ? 'job_2' : 'job_9',
        status: ['open', 'won', 'lost'][index % 3] ?? 'open',
        amountCents: 1000 * index,
      })),
    );
    const after = await open('summary');
    expect(after).toEqual(before);
    // The supervisor does see them.
    session = SUPERVISOR;
    expect((await open('summary'))?.glance.measures['all']).toEqual({ value: 35 });
  });

  it('filters on the route anchor only after the host allows that anchor', async () => {
    await seed(FIXTURE);
    session = TECHNICIAN;
    expect((await open('job', { jobId: 'job_1' }))?.glance.measures['all']).toEqual({ value: 2 });
    // A job the technician may not open: the page is withheld, not "0".
    expect(await open('job', { jobId: 'job_2' })).toBeUndefined();
  });

  it('keeps other tenants out', async () => {
    await seed(FIXTURE);
    session = OTHER_TENANT;
    // Tenant B's list authorization is refused outright: no page, so no number at all.
    expect(await open('summary')).toBeUndefined();
    // And tenant B's own records never reach tenant A.
    authorize.mockImplementation(
      (args) => args.anchor === null || args.tenantId === 'tenant-b' || canAccessJob(args),
    );
    await seed([{ jobId: 'job_1', status: 'open', amountCents: 5 }], OTHER_TENANT);
    session = SUPERVISOR;
    expect((await open('summary'))?.glance.measures['all']).toEqual({ value: 5 });
  });

  it('fails closed when the host rule throws', async () => {
    await seed(FIXTURE);
    authorize.mockImplementation((args) => {
      if (args.operation === 'read') throw new Error('db down');
      return true;
    });
    expect(await open('summary')).toBeUndefined();
    const reasons = capture.events
      .filter((event) => event.event === 'eachform.slot.panel_dropped')
      .map((event) => event.fields['reason']);
    expect(reasons).toContain('record_authorize_failed');
  });

  it('asks the host once per anchor, not per record', async () => {
    await seed(FIXTURE);
    authorize.mockClear();
    await open('job', { jobId: 'job_1' });
    expect(authorize.mock.calls.map(([args]) => [args.operation, args.anchor])).toEqual([
      ['list', 'job_1'],
      ['read', 'job_1'],
    ]);
  });
});

describe('bounded aggregates', () => {
  it(`scans at most ${AGGREGATE_SCAN_LIMIT} records and says the numbers are lower bounds`, async () => {
    await seed(
      Array.from({ length: AGGREGATE_SCAN_LIMIT + 5 }, () => ({ jobId: 'job_1', status: 'open' })),
    );
    const shown = await open('job', { jobId: 'job_1' });
    expect(shown?.glance.truncated).toBe(true);
    const count = shown?.glance.measures['all']?.value ?? 0;
    expect(count).toBeGreaterThanOrEqual(AGGREGATE_SCAN_LIMIT);
    expect(count).toBeLessThan(AGGREGATE_SCAN_LIMIT + 5);
  });

  it(`asks the host about at most ${AGGREGATE_ANCHOR_LIMIT} anchors`, async () => {
    await seed(
      Array.from({ length: AGGREGATE_ANCHOR_LIMIT + 10 }, (_, index) => ({
        jobId: `job_x${index}`,
        status: 'won',
      })),
    );
    authorize.mockClear();
    const shown = await open('glance');
    const reads = authorize.mock.calls.filter(([args]) => args.operation === 'read');
    expect(reads).toHaveLength(AGGREGATE_ANCHOR_LIMIT);
    expect(shown?.glance.truncated).toBe(true);
    expect(shown?.glance.measures['all']).toEqual({ value: AGGREGATE_ANCHOR_LIMIT });
  });
});

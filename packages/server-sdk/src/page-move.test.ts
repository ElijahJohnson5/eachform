/**
 * Board moves (ADR-0038): a card moves only when the board shows it to the user now, the board
 * declares a move from its stored value, the record is at the version the browser saw and the
 * access class allows `transition` on its stored anchor. Only the board's field changes; a retry
 * of the same attempt finds its own write; every refusal writes nothing and carries the page as
 * it renders now.
 */

import { validateValue } from '@eachform/protocol';
import type {
  CollectionDefinition,
  FeatureStorage,
  SubmitAuditEvent,
  UiTree,
} from '@eachform/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import { startFakeRuntime } from './fake-runtime.ts';
import type { FakeInstalledPanel, FakeRuntime } from './fake-runtime.ts';
import type { AccessAuthorizeArgs } from './registry.ts';
import { createEachformServer, featureStorage } from './server.ts';
import type { EachformServer } from './server.ts';
import { memoryStore } from './storage/memory.ts';
import { browserPost } from './test-phase2.ts';
import { captureLogger } from './testing.ts';

const FEATURE = 'issue-board';

const ISSUES: CollectionDefinition = {
  version: 1,
  record: {
    type: 'object',
    additionalProperties: false,
    required: ['jobId', 'summary', 'status'],
    properties: {
      jobId: { type: 'string', maxLength: 128 },
      summary: { type: 'string', minLength: 1, maxLength: 120 },
      status: { type: 'string', enum: ['open', 'in_progress', 'resolved'] },
    },
  },
  indexes: ['jobId', 'status'],
  maxRecordBytes: 4096,
  maxRecordsPerTenant: 1000,
  access: { class: 'job-anchored', anchor: 'jobId' },
};
const STORAGE: FeatureStorage = { protocol: 1, collections: { issues: ISSUES } };

const BOARD_TREE: UiTree = {
  protocol: 1,
  data: { issues: { query: { collection: 'issues', limit: 50 } } },
  root: {
    type: 'board',
    id: 'issues',
    source: 'issues',
    field: 'status',
    columns: [
      { value: 'open', label: 'Open' },
      { value: 'in_progress', label: 'In progress' },
      { value: 'resolved', label: 'Resolved' },
    ],
    title: { bind: 'item.body.summary' },
    moves: [
      { from: ['open'], to: 'in_progress' },
      { from: ['open', 'in_progress'], to: 'resolved' },
    ],
  },
};

function panel(operations: string[]): FakeInstalledPanel {
  return {
    feature: FEATURE,
    panelId: 'board',
    tree: BOARD_TREE,
    storage: STORAGE,
    grantedCollections: ['issues'],
    collectionOperations: { issues: operations },
  };
}

const SUPERVISOR: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'u_sup', roles: ['supervisor'] },
};
const TECHNICIAN: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'u_tech', roles: ['technician'] },
};

let runtime: FakeRuntime;
let session: TrustedContext;
let audits: SubmitAuditEvent[];
let eachform: EachformServer;
/** Jobs whose records the host refuses to move (and, in `hidden`, to show). */
let frozen: Set<string>;
let hidden: Set<string>;

beforeAll(async () => {
  runtime = await startFakeRuntime();
});

afterAll(async () => {
  await runtime.close();
});

beforeEach(() => {
  runtime.reset();
  runtime.pages = () => [
    { slug: 'board', title: 'Board', panel: panel(['list', 'read', 'transition']) },
  ];
  session = SUPERVISOR;
  audits = [];
  frozen = new Set();
  hidden = new Set();
  eachform = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    runtime: runtime.config,
    resolveContext: () => session,
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    logger: captureLogger().logger,
    slotRoute: { allowedOrigins: ['http://app.test'] },
    storage: memoryStore(),
    onSubmitAudit: (event) => {
      validateValue('submit-audit-event', event);
      audits.push(event);
    },
  });
  eachform.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'A feature page.',
    context: z.strictObject({ jobId: z.string().min(1).max(128).optional() }),
    permissions: ['jobs.read'],
    accessClasses: {
      'job-anchored': {
        description: 'Records about a job follow the job.',
        anchor: { entity: 'job', context: 'jobId' },
        operations: ['read', 'list', 'transition'],
        roles: { transition: ['supervisor'] },
        authorize: (args: AccessAuthorizeArgs) => {
          if (args.tenantId !== 'tenant-a') return false;
          if (args.anchor === null) return args.operation === 'list';
          if (hidden.has(args.anchor)) return false;
          return args.operation !== 'transition' || !frozen.has(args.anchor);
        },
      },
    },
    authorize: () => true,
  });
});

function store(): ReturnType<NonNullable<ReturnType<typeof featureStorage>>['featureStore']> {
  const storage = featureStorage(eachform)?.featureStore(SUPERVISOR, {
    id: FEATURE,
    storage: STORAGE,
    grantedCollections: ['issues'],
  });
  if (!storage) throw new Error('storage is configured');
  return storage;
}

async function seed(id: string, jobId: string, status: string): Promise<number> {
  const saved = await store()
    .collection('issues')
    .save(id, { jobId, summary: `Issue ${id}`, status }, { expectedVersion: null });
  return saved.version;
}

async function statusOf(id: string): Promise<unknown> {
  return (await store().collection('issues').get(id))?.body['status'];
}

const KEY = '0123456789abcdef0123456789abcdef';

async function move(
  record: string,
  to: string,
  expectedVersion: number,
  extra: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await eachform.handlePageSubmitRequest(
    browserPost('/api/eachform/page-submit', {
      surface: 'custom.page',
      slug: 'board',
      pageContext: {},
      feature: FEATURE,
      pageId: 'board',
      formId: 'issues',
      values: {},
      expectedVersion,
      idempotencyKey: KEY,
      move: { record, to },
      ...extra,
    }),
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- route answers are JSON objects
  const body = JSON.parse(await response.text()) as Record<string, unknown>;
  if (response.status === 200) validateValue('submit-response', body);
  else validateValue('submit-problem', body);
  return { status: response.status, body };
}

/** The status of each card in a refreshed panel, by record id. */
function columnsOf(body: Record<string, unknown>): Record<string, unknown> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated above
  const shown = body['panel'] as {
    data: { issues: { items: { id: string; body: { status: string } }[] } };
  };
  return Object.fromEntries(shown.data.issues.items.map((item) => [item.id, item.body.status]));
}

describe('board moves', () => {
  it('moves a card through a declared move and answers the refreshed board', async () => {
    const version = await seed('iss_1', 'job_1', 'open');
    const answer = await move('iss_1', 'in_progress', version);
    expect(answer.status).toBe(200);
    expect(columnsOf(answer.body)).toEqual({ iss_1: 'in_progress' });
    expect(await statusOf('iss_1')).toBe('in_progress');
    expect(audits.map((event) => [event.outcome, event.trigger])).toEqual([
      ['written', { kind: 'board', id: 'issues' }],
    ]);
  });

  it('serves whether the actor may move cards at all', async () => {
    await seed('iss_1', 'job_1', 'open');
    const asSupervisor = await eachform.resolvePage(session, {
      surface: 'custom.page',
      slug: 'board',
      pageContext: {},
    });
    session = TECHNICIAN;
    const asTechnician = await eachform.resolvePage(session, {
      surface: 'custom.page',
      slug: 'board',
      pageContext: {},
    });
    if (asSupervisor.status !== 'ok' || asTechnician.status !== 'ok') throw new Error('page');
    validateValue('page-response', { page: asSupervisor.page });
    expect(asSupervisor.page.panel.boards).toEqual({ issues: { canMove: true } });
    expect(asTechnician.page.panel.boards).toEqual({ issues: { canMove: false } });
  });

  it('replays a retry of the same attempt instead of refusing it', async () => {
    const version = await seed('iss_1', 'job_1', 'open');
    expect((await move('iss_1', 'resolved', version)).status).toBe(200);
    const retry = await move('iss_1', 'resolved', version);
    expect(retry.status).toBe(200);
    expect(audits.map((event) => event.outcome)).toEqual(['written', 'replayed']);
  });

  it('refuses a move the board does not declare, with the board as it is', async () => {
    const version = await seed('iss_1', 'job_1', 'resolved');
    const answer = await move('iss_1', 'open', version);
    expect(answer).toMatchObject({ status: 409, body: { code: 'transition_not_allowed' } });
    expect(columnsOf(answer.body)).toEqual({ iss_1: 'resolved' });
    expect(await statusOf('iss_1')).toBe('resolved');
    expect(audits.map((event) => [event.outcome, event.code])).toEqual([
      ['refused', 'transition_not_allowed'],
    ]);
  });

  it('refuses a stale card: someone else moved it first', async () => {
    const version = await seed('iss_1', 'job_1', 'open');
    expect((await move('iss_1', 'in_progress', version)).status).toBe(200);
    const stale = await move('iss_1', 'resolved', version, {
      idempotencyKey: 'fedcba9876543210fedcba9876543210',
    });
    expect(stale).toMatchObject({ status: 409, body: { code: 'version_conflict' } });
    expect(columnsOf(stale.body)).toEqual({ iss_1: 'in_progress' });
    expect(await statusOf('iss_1')).toBe('in_progress');
  });

  it('refuses an actor without a transition role, and a host rule that refuses the job', async () => {
    const version = await seed('iss_1', 'job_1', 'open');
    session = TECHNICIAN;
    expect(await move('iss_1', 'in_progress', version)).toMatchObject({
      status: 403,
      body: { code: 'forbidden' },
    });
    session = SUPERVISOR;
    frozen.add('job_1');
    const refused = await move('iss_1', 'in_progress', version);
    expect(refused).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    expect(columnsOf(refused.body)).toEqual({ iss_1: 'open' });
    expect(await statusOf('iss_1')).toBe('open');
  });

  it('never moves a record the board does not show the user', async () => {
    const version = await seed('iss_1', 'job_1', 'open');
    await seed('iss_2', 'job_2', 'open');
    hidden.add('job_1');
    const answer = await move('iss_1', 'in_progress', version);
    expect(answer).toMatchObject({ status: 404, body: { code: 'not_found' } });
    expect(columnsOf(answer.body)).toEqual({ iss_2: 'open' });
    expect(await statusOf('iss_1')).toBe('open');
    // A record of another feature's collection, or one that does not exist, likewise.
    expect((await move('nope', 'in_progress', 1)).status).toBe(404);
  });

  it('refuses a move to a form, values with a move, and a board without the operation', async () => {
    const version = await seed('iss_1', 'job_1', 'open');
    expect((await move('iss_1', 'in_progress', version, { formId: 'other' })).status).toBe(404);
    expect(
      (await move('iss_1', 'in_progress', version, { values: { status: 'resolved' } })).status,
    ).toBe(400);
    runtime.pages = () => [{ slug: 'board', title: 'Board', panel: panel(['list', 'read']) }];
    // The runtime withholds a board whose moves the installation was not granted.
    expect((await move('iss_1', 'in_progress', version)).status).toBe(404);
    expect(await statusOf('iss_1')).toBe('open');
  });
});

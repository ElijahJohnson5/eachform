/**
 * Action sequences on page forms (ADR-0018): a transition of one state field and a host action,
 * run as one journaled execution per idempotency key. Authority before anything runs and before
 * each step; refusals that leave nothing behind; partial and unknown outcomes that never report
 * success; retries of the same execution that resume and never repeat a step.
 */

import { validateValue } from '@eachform/protocol';
import type {
  ActionAuditEvent,
  CollectionDefinition,
  FeatureStorage,
  SubmitAuditEvent,
  UiTree,
} from '@eachform/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import { startFakeRuntime } from './fake-runtime.ts';
import type { FakeInstalledPanel, FakeRuntime } from './fake-runtime.ts';
import type { AccessAuthorizeArgs } from './registry.ts';
import { createEachformServer, featureStorage } from './server.ts';
import type { EachformServer } from './server.ts';
import { memoryStore } from './storage/memory.ts';
import type { MemoryStore } from './storage/memory.ts';
import { deadlines, untilPending } from './test-clock.ts';
import { browserPost } from './test-phase2.ts';
import { captureLogger } from './testing.ts';

const FEATURE = 'issues-like';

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

/** One issue by the route's record id, and a form resolving it with a note. */
const RESOLVE_TREE: UiTree = {
  protocol: 1,
  data: { issue: { record: { collection: 'issues', id: { bind: 'slot.recordId' } } } },
  root: {
    type: 'form',
    id: 'resolve',
    submit: {
      steps: [
        {
          id: 'resolve',
          transition: {
            record: 'issue',
            field: 'status',
            from: ['open', 'in_progress'],
            to: 'resolved',
          },
        },
        {
          id: 'note',
          action: {
            name: 'jobs.addNote',
            input: { jobId: { bind: 'data.issue.body.jobId' }, text: { bind: 'form.note' } },
          },
        },
      ],
    },
    children: [{ type: 'input', inputType: 'text', name: 'note', label: 'Note', maxLength: 500 }],
  },
};

const PANEL: FakeInstalledPanel = {
  feature: FEATURE,
  panelId: 'issue-resolve',
  tree: RESOLVE_TREE,
  storage: STORAGE,
  grantedCollections: ['issues'],
  collectionOperations: { issues: ['read', 'update', 'transition'] },
};

const SUPERVISOR: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'u_sup', roles: ['supervisor'] },
};
const TECHNICIAN: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'u_tech', roles: ['technician'] },
};

let runtime: FakeRuntime;
let adapter: MemoryStore;
let session: TrustedContext;
let submitAudits: SubmitAuditEvent[];
let actionAudits: ActionAuditEvent[];
let notes: string[];
let run: Mock<(text: string, key: string) => Promise<unknown>>;
let eachform: EachformServer;

function build(): EachformServer {
  const server = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    runtime: runtime.config,
    resolveContext: () => session,
    permissions: {
      'jobs.read': { description: 'Read jobs' },
      'jobs.notes.write': { description: 'Note on jobs' },
    },
    logger: captureLogger().logger,
    slotRoute: { allowedOrigins: ['http://app.test'] },
    storage: adapter,
    onSubmitAudit: (event) => {
      validateValue('submit-audit-event', event);
      submitAudits.push(event);
    },
    onAudit: (event) => {
      actionAudits.push(event);
    },
  });
  server.action('jobs.addNote', {
    version: '1.0.0',
    description: 'Adds a note to a job.',
    input: z.strictObject({ jobId: z.string(), text: z.string().min(1).max(500) }),
    output: z.strictObject({ noteId: z.string() }),
    permissions: ['jobs.notes.write'],
    timeoutMs: 100,
    authorize: ({ tenantId, input }) => tenantId === 'tenant-a' && input.jobId === 'job_done',
    run: ({ input, idempotencyKey }) => run(input.text, idempotencyKey),
  });
  server.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'A feature page.',
    context: z.strictObject({ recordId: z.string().min(1).max(64).optional() }),
    permissions: ['jobs.read'],
    actions: ['jobs.addNote'],
    recordContext: 'recordId',
    accessClasses: {
      'job-anchored': {
        description: 'Records about a job follow the job.',
        anchor: { entity: 'job', context: 'recordId' },
        operations: ['read', 'update', 'transition'],
        roles: { transition: ['supervisor'] },
        // The host rule: everyone reads; update only on open jobs; transition on any job.
        authorize: (args: AccessAuthorizeArgs) =>
          args.tenantId === 'tenant-a' &&
          (args.operation !== 'update' || args.anchor !== 'job_done'),
      },
    },
    authorize: () => true,
  });
  return server;
}

beforeAll(async () => {
  runtime = await startFakeRuntime();
});

afterAll(async () => {
  await runtime.close();
});

beforeEach(() => {
  runtime.reset();
  adapter = memoryStore();
  session = SUPERVISOR;
  submitAudits = [];
  actionAudits = [];
  notes = [];
  run = vi.fn<(text: string, key: string) => Promise<unknown>>((text, key) => {
    // The host's own idempotency: one note per key.
    if (!notes.includes(key)) notes.push(key);
    return Promise.resolve({ noteId: `note_${text.length}` });
  });
  runtime.pages = () => [{ slug: 'issue', title: 'Issue', panel: PANEL }];
  eachform = build();
});

async function seedIssue(status = 'open'): Promise<{ id: string; version: number }> {
  const store = featureStorage(eachform)?.featureStore(SUPERVISOR, {
    id: FEATURE,
    storage: STORAGE,
    grantedCollections: ['issues'],
  });
  if (!store) throw new Error('storage is configured');
  const saved = await store.collection('issues').save(
    'iss_1',
    { jobId: 'job_done', summary: 'Scratched door', status },
    {
      expectedVersion: null,
    },
  );
  return { id: saved.id, version: saved.version };
}

async function stored(): Promise<{ version: number; body: Record<string, unknown> } | null> {
  const store = featureStorage(eachform)?.featureStore(SUPERVISOR, {
    id: FEATURE,
    storage: STORAGE,
    grantedCollections: ['issues'],
  });
  return (await store?.collection('issues').get('iss_1')) ?? null;
}

const KEY = '0123456789abcdef0123456789abcdef';

async function submit(
  values: Record<string, unknown>,
  expectedVersion: number,
  idempotencyKey = KEY,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await eachform.handlePageSubmitRequest(
    browserPost('/api/eachform/page-submit', {
      surface: 'custom.page',
      slug: 'issue',
      pageContext: { recordId: 'iss_1' },
      feature: FEATURE,
      pageId: 'issue-resolve',
      formId: 'resolve',
      values,
      expectedVersion,
      idempotencyKey,
    }),
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- route answers are JSON objects
  const body = JSON.parse(await response.text()) as Record<string, unknown>;
  if (response.status === 200) validateValue('submit-response', body);
  else validateValue('submit-problem', body);
  return { status: response.status, body };
}

const SUCCEEDED = [
  { id: 'resolve', kind: 'transition', state: 'succeeded' },
  { id: 'note', kind: 'action', state: 'succeeded' },
];

describe('action sequences', () => {
  it('moves the issue and adds the note once, then replays the same execution', async () => {
    const { version } = await seedIssue();
    const done = await submit({ note: 'Refunded the visit' }, version);
    expect(done).toMatchObject({ status: 200, body: { steps: SUCCEEDED } });
    expect(await stored()).toMatchObject({
      version: version + 1,
      body: { jobId: 'job_done', summary: 'Scratched door', status: 'resolved' },
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(submitAudits.map((e) => e.outcome)).toEqual(['written']);
    expect(actionAudits.map((e) => e.outcome)).toEqual(['succeeded']);

    // The same attempt again (e.g. a lost answer): nothing runs, the same success.
    const again = await submit({ note: 'Refunded the visit' }, version);
    expect(again).toMatchObject({ status: 200, body: { steps: SUCCEEDED } });
    expect(run).toHaveBeenCalledTimes(1);
    expect((await stored())?.version).toBe(version + 1);
    // The same key with other values is another request: refused.
    expect(await submit({ note: 'Something else' }, version)).toMatchObject({
      status: 409,
      body: { code: 'idempotency_conflict' },
    });
  });

  it('refuses an actor without the transition role before anything runs', async () => {
    const { version } = await seedIssue();
    session = TECHNICIAN;
    expect(await submit({ note: 'x' }, version)).toMatchObject({
      status: 403,
      body: { code: 'forbidden' },
    });
    expect(await stored()).toMatchObject({ version, body: { status: 'open' } });
    expect(run).not.toHaveBeenCalled();
    // Nothing was done, so the key holds nothing: a supervisor's attempt is a new execution.
    session = SUPERVISOR;
    expect(await submit({ note: 'x' }, version, 'f'.repeat(32))).toMatchObject({ status: 200 });
  });

  it('refuses a transition from a state not among `from`, and a stale version', async () => {
    const { version } = await seedIssue('resolved');
    expect(await submit({ note: 'x' }, version)).toMatchObject({
      status: 409,
      body: { code: 'transition_not_allowed' },
    });
    expect(await submit({ note: 'x' }, version + 1, 'e'.repeat(32))).toMatchObject({
      status: 409,
      body: { code: 'version_conflict', current: { version } },
    });
    expect(await stored()).toMatchObject({ version, body: { status: 'resolved' } });
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses an action the host does not authorize before the transition runs', async () => {
    const store = featureStorage(eachform)?.featureStore(SUPERVISOR, {
      id: FEATURE,
      storage: STORAGE,
      grantedCollections: ['issues'],
    });
    const saved = await store?.collection('issues').save(
      'iss_1',
      { jobId: 'job_other', summary: 'x', status: 'open' },
      {
        expectedVersion: null,
      },
    );
    expect(await submit({ note: 'x' }, saved?.version ?? 0)).toMatchObject({
      status: 403,
      body: { code: 'action_denied' },
    });
    expect(await stored()).toMatchObject({ body: { status: 'open' } });
    expect(run).not.toHaveBeenCalled();
  });

  it('reports a partial execution and resumes it without a second transition or note', async () => {
    const { version } = await seedIssue();
    run.mockRejectedValueOnce(new Error('job_notes insert failed'));
    const first = await submit({ note: 'Refunded' }, version);
    expect(first).toMatchObject({
      status: 500,
      body: {
        code: 'sequence_incomplete',
        outcome: 'partial',
        steps: [
          { id: 'resolve', kind: 'transition', state: 'succeeded' },
          { id: 'note', kind: 'action', state: 'failed', code: 'action_failed' },
        ],
      },
    });
    expect(await stored()).toMatchObject({ version: version + 1, body: { status: 'resolved' } });
    expect(notes).toEqual([]);

    const retry = await submit({ note: 'Refunded' }, version);
    expect(retry.status).toBe(200);
    expect(retry.body['steps']).toEqual(SUCCEEDED);
    expect((await stored())?.version).toBe(version + 1);
    expect(notes).toHaveLength(1);
    expect(run).toHaveBeenCalledTimes(2);
    // Both attempts used one key for the note.
    expect(new Set(run.mock.calls.map(([, key]) => key)).size).toBe(1);
    expect(submitAudits.map((e) => e.outcome)).toEqual(['written']);
  });

  it('reports an unknown outcome as unresolved and never runs the step again', async () => {
    const { version } = await seedIssue();
    run.mockImplementationOnce(() => new Promise(() => {}));
    const pending = submit({ note: 'Refunded' }, version);
    // The note's run is in flight under its deadline (the SDK's manual test clock): let it lapse.
    await vi.waitFor(() => {
      expect(run).toHaveBeenCalledTimes(1);
    });
    await untilPending(1);
    deadlines().advance(200);
    const first = await pending;
    expect(first).toMatchObject({
      status: 500,
      body: {
        code: 'sequence_incomplete',
        outcome: 'unresolved',
        steps: [
          { id: 'resolve', state: 'succeeded' },
          { id: 'note', state: 'unknown', code: 'action_timeout' },
        ],
      },
    });
    const retry = await submit({ note: 'Refunded' }, version);
    expect(retry).toMatchObject({ status: 500, body: { outcome: 'unresolved' } });
    expect(run).toHaveBeenCalledTimes(1);
    expect((await stored())?.version).toBe(version + 1);
  });
});

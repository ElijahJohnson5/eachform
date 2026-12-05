/**
 * Clearing a stored date or amount (ADR-0035): an edit form submits `null` for an emptied
 * date, date-time, amount or reference field, and the page save removes it from the record; a
 * required field refuses it like any missing value, and other fields never take `null`.
 */

import type {
  CollectionDefinition,
  FeatureStorage,
  ResolvedPanel,
  UiTree,
} from '@eachform/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import { startFakeRuntime } from './fake-runtime.ts';
import type { FakeInstalledPanel, FakePage, FakeRuntime } from './fake-runtime.ts';
import { createEachformServer } from './server.ts';
import type { EachformServer } from './server.ts';
import { memoryStore } from './storage/memory.ts';
import { browserPost } from './test-phase2.ts';
import { captureLogger } from './testing.ts';

const FEATURE = 'task-kinds';

const TASKS: CollectionDefinition = {
  version: 1,
  record: {
    type: 'object',
    additionalProperties: false,
    required: ['title', 'jobId', 'startsOn'],
    properties: {
      title: { type: 'string', minLength: 1, maxLength: 120 },
      jobId: { type: 'string', maxLength: 128 },
      startsOn: { type: 'string', kind: 'date' },
      due: { type: 'string', kind: 'date' },
      estimate: { type: 'integer', kind: 'money', currency: 'USD', minimum: 0 },
    },
  },
  indexes: ['jobId'],
  maxRecordBytes: 4096,
  maxRecordsPerTenant: 1000,
  access: { class: 'job-anchored', anchor: 'jobId' },
};
const STORAGE: FeatureStorage = { protocol: 1, collections: { tasks: TASKS } };

const ADD_TREE: UiTree = {
  protocol: 1,
  data: {},
  root: {
    type: 'form',
    id: 'add',
    submit: { createRecord: { collection: 'tasks', set: { jobId: { bind: 'slot.jobId' } } } },
    children: [
      { type: 'input', inputType: 'text', name: 'title', label: 'Title', maxLength: 120 },
      { type: 'dateInput', name: 'startsOn', label: 'Starts on' },
      { type: 'dateInput', name: 'due', label: 'Due date' },
      { type: 'moneyInput', name: 'estimate', label: 'Estimate', currency: 'USD', min: 0 },
    ],
  },
};

const EDIT_TREE: UiTree = {
  protocol: 1,
  data: { task: { record: { collection: 'tasks', id: { bind: 'slot.recordId' } } } },
  root: {
    type: 'form',
    id: 'edit',
    submit: { saveRecord: { collection: 'tasks', id: { bind: 'slot.recordId' } } },
    children: [
      { type: 'input', inputType: 'text', name: 'title', label: 'Title', maxLength: 120 },
      { type: 'dateInput', name: 'startsOn', label: 'Starts on' },
      { type: 'dateInput', name: 'due', label: 'Due date' },
      { type: 'moneyInput', name: 'estimate', label: 'Estimate', currency: 'USD', min: 0 },
    ],
  },
};

function installed(panelId: string, tree: UiTree): FakeInstalledPanel {
  return {
    feature: FEATURE,
    panelId,
    tree,
    storage: STORAGE,
    grantedCollections: ['tasks'],
    collectionOperations: { tasks: ['read', 'list', 'create', 'update'] },
  };
}

const PAGES: readonly FakePage[] = [
  { slug: 'task-add', title: 'Add a task', panel: installed('task-add', ADD_TREE) },
  { slug: 'task-edit', title: 'Edit task', panel: installed('task-edit', EDIT_TREE) },
];

const SESSION: TrustedContext = { tenantId: 'tenant-a', actor: { id: 'u_sup', roles: ['lead'] } };

let runtime: FakeRuntime;
let eachform: EachformServer;
let written: string[];

beforeAll(async () => {
  runtime = await startFakeRuntime();
});

afterAll(async () => {
  await runtime.close();
});

beforeEach(() => {
  runtime.reset();
  runtime.pages = () => PAGES;
  written = [];
  eachform = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    runtime: runtime.config,
    resolveContext: () => SESSION,
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    logger: captureLogger().logger,
    slotRoute: { allowedOrigins: ['http://app.test'] },
    storage: memoryStore(),
    onSubmitAudit: (event) => {
      if (event.record !== undefined) written.push(event.record.id);
    },
  });
  eachform.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'A feature page under /custom/<slug>.',
    context: z.strictObject({
      jobId: z.string().min(1).max(128).optional(),
      recordId: z.string().min(1).max(64).optional(),
    }),
    permissions: ['jobs.read'],
    recordContext: 'recordId',
    accessClasses: {
      'job-anchored': {
        description: 'Records about a job follow the job.',
        anchor: { entity: 'job', context: 'jobId' },
        operations: ['read', 'list', 'create', 'update'],
        roles: { create: ['lead'], update: ['lead'] },
        authorize: () => true,
      },
    },
    authorize: () => true,
  });
});

let keys = 0;

async function submit(
  slug: string,
  pageContext: Record<string, unknown>,
  formId: string,
  values: Record<string, unknown>,
  expectedVersion?: number,
): Promise<{ status: number; body: Record<string, unknown> }> {
  keys += 1;
  const response = await eachform.handlePageSubmitRequest(
    browserPost('/api/eachform/page-submit', {
      surface: 'custom.page',
      slug,
      pageContext,
      feature: FEATURE,
      pageId: slug,
      formId,
      values,
      idempotencyKey: keys.toString(16).padStart(32, '0'),
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
    }),
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- route answers are JSON objects
  const body = JSON.parse(await response.text()) as Record<string, unknown>;
  return { status: response.status, body };
}

/** A task with a start, a due date and an estimate; its id. */
async function addTask(): Promise<string> {
  const values = { title: 'Ladder', startsOn: '2027-01-04', due: '2027-01-15', estimate: 125_050 };
  const answer = await submit('task-add', { jobId: 'job_1' }, 'add', values);
  expect(answer.status).toBe(200);
  const id = written.at(-1);
  if (id === undefined) throw new Error('no record written');
  return id;
}

const bodyOf = (answer: { body: Record<string, unknown> }): unknown =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a submit-response panel
  (answer.body['panel'] as ResolvedPanel).data['task'];

describe('clearing a stored date or amount', () => {
  it('removes an optional field submitted as null, keeping the rest', async () => {
    const id = await addTask();
    const answer = await submit(
      'task-edit',
      { recordId: id },
      'edit',
      { title: 'Ladder', due: null, estimate: null },
      1,
    );
    expect(answer.status).toBe(200);
    expect(bodyOf(answer)).toMatchObject({
      version: 2,
      body: { title: 'Ladder', startsOn: '2027-01-04', jobId: 'job_1' },
    });
    expect(bodyOf(answer)).not.toHaveProperty('body.due');
    expect(bodyOf(answer)).not.toHaveProperty('body.estimate');
  });

  it('refuses to clear a required field, and null for any other kind of field', async () => {
    const id = await addTask();
    const required = await submit('task-edit', { recordId: id }, 'edit', { startsOn: null }, 1);
    expect(required.status).toBe(422);
    expect(required.body['errors']).toEqual([
      { field: 'startsOn', message: 'This field is required.' },
    ]);
    const text = await submit('task-edit', { recordId: id }, 'edit', { title: null }, 1);
    expect(text.status).toBe(422);
    expect(text.body['errors']).toEqual([{ field: 'title', message: 'Must be text.' }]);
  });

  it('creates without a field submitted as null', async () => {
    const values = { title: 'Drill', startsOn: '2027-01-04', due: null };
    const answer = await submit('task-add', { jobId: 'job_1' }, 'add', values);
    expect(answer.status).toBe(200);
  });
});

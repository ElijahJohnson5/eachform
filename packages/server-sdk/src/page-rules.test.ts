/* oxlint-disable unicorn/no-thenable -- `when` nodes have a `then` branch */
/**
 * Conditional fields and the request's day on the page routes (ADR-0037): the host SDK applies a
 * form's rules exactly as the renderer does. A reason that is shown and required when the status
 * is rejected is refused when missing; a reason sent while it is hidden is ignored (a stored one
 * stays); a page that reads `now.today` gets the day in the trusted context's time zone.
 */

import type {
  CollectionDefinition,
  Condition,
  FeatureStorage,
  ResolvedPanel,
  UiTree,
} from '@eachform/protocol';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import { startFakeRuntime } from './fake-runtime.ts';
import type { FakeInstalledPanel, FakePage, FakeRuntime } from './fake-runtime.ts';
import { createEachformServer } from './server.ts';
import type { EachformServer } from './server.ts';
import { memoryStore } from './storage/memory.ts';
import { browserPost } from './test-phase2.ts';
import { captureLogger } from './testing.ts';

const FEATURE = 'quote-tracking';

const QUOTES: CollectionDefinition = {
  version: 1,
  record: {
    type: 'object',
    additionalProperties: false,
    required: ['jobId', 'status'],
    properties: {
      jobId: { type: 'string', maxLength: 128 },
      status: { type: 'string', enum: ['open', 'accepted', 'rejected'] },
      reason: { type: 'string', kind: 'longText', maxLength: 2000 },
      quantity: { type: 'integer', minimum: 0 },
      unitPrice: { type: 'integer', kind: 'money', currency: 'USD' },
    },
  },
  indexes: ['jobId'],
  maxRecordBytes: 4096,
  maxRecordsPerTenant: 1000,
  access: { class: 'job-anchored', anchor: 'jobId' },
};
const STORAGE: FeatureStorage = { protocol: 1, collections: { quotes: QUOTES } };

const REJECTED: Condition = { eq: [{ bind: 'form.status' }, 'rejected'] };

function controls(prefix: string | undefined): UiTree['root'][] {
  const value = (field: string): { value?: { bind: string } } =>
    prefix === undefined ? {} : { value: { bind: `${prefix}.${field}` } };
  return [
    {
      type: 'select',
      name: 'status',
      label: 'Status',
      options: [
        { value: 'open', label: 'Open' },
        { value: 'accepted', label: 'Accepted' },
        { value: 'rejected', label: 'Rejected' },
      ],
      ...value('status'),
    },
    {
      type: 'when',
      test: REJECTED,
      then: {
        type: 'textArea',
        name: 'reason',
        label: 'Reason',
        requiredWhen: REJECTED,
        ...value('reason'),
      },
    },
    {
      type: 'input',
      inputType: 'number',
      name: 'quantity',
      label: 'Quantity',
      min: 0,
      ...value('quantity'),
    },
    {
      type: 'moneyInput',
      name: 'unitPrice',
      label: 'Unit price',
      currency: 'USD',
      requiredWhen: { gt: [{ bind: 'form.quantity' }, 0] },
      ...value('unitPrice'),
    },
    {
      type: 'keyValue',
      items: [
        {
          label: 'Total',
          value: { round: { mul: [{ bind: 'form.quantity' }, { bind: 'form.unitPrice' }] } },
          format: { kind: 'money', currency: 'USD' },
        },
      ],
    },
  ];
}

const ADD_TREE: UiTree = {
  protocol: 1,
  data: {},
  root: {
    type: 'form',
    id: 'add',
    submit: { createRecord: { collection: 'quotes', set: { jobId: { bind: 'slot.jobId' } } } },
    children: controls(undefined),
  },
};

const EDIT_TREE: UiTree = {
  protocol: 1,
  data: { quote: { record: { collection: 'quotes', id: { bind: 'slot.recordId' } } } },
  root: {
    type: 'stack',
    children: [
      {
        type: 'keyValue',
        items: [
          {
            label: 'Days open',
            value: { days: [{ bind: 'data.quote.createdAt' }, { bind: 'now.today' }] },
          },
        ],
      },
      {
        type: 'form',
        id: 'edit',
        submit: { saveRecord: { collection: 'quotes', id: { bind: 'slot.recordId' } } },
        children: controls('data.quote.body'),
      },
    ],
  },
};

function installed(panelId: string, tree: UiTree): FakeInstalledPanel {
  return {
    feature: FEATURE,
    panelId,
    tree,
    storage: STORAGE,
    grantedCollections: ['quotes'],
    collectionOperations: { quotes: ['read', 'list', 'create', 'update'] },
  };
}

const PAGES: readonly FakePage[] = [
  { slug: 'quote-add', title: 'Add a quote', panel: installed('quote-add', ADD_TREE) },
  { slug: 'quote-edit', title: 'Edit quote', panel: installed('quote-edit', EDIT_TREE) },
];

const SESSION: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'u_sup', roles: ['lead'] },
  timeZone: 'Pacific/Auckland',
};

let runtime: FakeRuntime;
let eachform: EachformServer;
let written: string[];

beforeAll(async () => {
  runtime = await startFakeRuntime();
});

afterAll(async () => {
  await runtime.close();
});

afterEach(() => {
  vi.useRealTimers();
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

async function addQuote(values: Record<string, unknown>): Promise<string> {
  const answer = await submit('quote-add', { jobId: 'job_1' }, 'add', values);
  expect(answer.status).toBe(200);
  const id = written.at(-1);
  if (id === undefined) throw new Error('no record written');
  return id;
}

const panelOf = (answer: { body: Record<string, unknown> }): ResolvedPanel & { now?: unknown } =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a submit-response panel
  answer.body['panel'] as ResolvedPanel & { now?: unknown };

describe('a reason shown and required when the status is rejected', () => {
  it('refuses a rejected quote without a reason', async () => {
    const answer = await submit('quote-add', { jobId: 'job_1' }, 'add', {
      status: 'rejected',
      reason: '',
    });
    expect(answer.status).toBe(422);
    expect(answer.body['errors']).toEqual([
      { field: 'reason', message: 'This field is required.' },
    ]);
    expect(written).toHaveLength(0);
  });

  it('refuses one that leaves the reason out altogether', async () => {
    const answer = await submit('quote-add', { jobId: 'job_1' }, 'add', { status: 'rejected' });
    expect(answer.status).toBe(422);
    expect(answer.body['errors']).toEqual([
      { field: 'reason', message: 'This field is required.' },
    ]);
  });

  it('saves a rejected quote with its reason', async () => {
    const id = await addQuote({ status: 'rejected', reason: 'Over budget' });
    const answer = await submit(
      'quote-edit',
      { recordId: id },
      'edit',
      { status: 'rejected', reason: 'Over budget' },
      1,
    );
    expect(answer.status).toBe(200);
    expect(panelOf(answer).data['quote']).toMatchObject({
      body: { status: 'rejected', reason: 'Over budget' },
    });
  });

  it('ignores a reason sent while it is hidden', async () => {
    const id = await addQuote({ status: 'open', reason: 'Sent anyway', quantity: 0 });
    const answer = await submit('quote-edit', { recordId: id }, 'edit', { status: 'open' }, 1);
    expect(panelOf(answer).data['quote']).not.toHaveProperty('body.reason');
  });

  it('keeps a stored reason when the status moves on, whatever is sent for it', async () => {
    const id = await addQuote({ status: 'rejected', reason: 'Over budget' });
    const answer = await submit(
      'quote-edit',
      { recordId: id },
      'edit',
      { status: 'accepted', reason: 'Changed' },
      1,
    );
    expect(answer.status).toBe(200);
    expect(panelOf(answer).data['quote']).toMatchObject({
      body: { status: 'accepted', reason: 'Over budget' },
    });
  });

  it('does not check a hidden value at all', async () => {
    const answer = await submit('quote-add', { jobId: 'job_1' }, 'add', {
      status: 'open',
      reason: 42,
    });
    expect(answer.status).toBe(200);
  });

  it('still refuses a name the form does not have', async () => {
    const answer = await submit('quote-add', { jobId: 'job_1' }, 'add', {
      status: 'open',
      discount: 1,
    });
    expect(answer.status).toBe(422);
    expect(answer.body).not.toHaveProperty('errors');
  });
});

describe('required when a number is above zero', () => {
  it('requires a unit price once there is a quantity', async () => {
    const answer = await submit('quote-add', { jobId: 'job_1' }, 'add', {
      status: 'open',
      quantity: 3,
      unitPrice: null,
    });
    expect(answer.status).toBe(422);
    expect(answer.body['errors']).toEqual([
      { field: 'unitPrice', message: 'This field is required.' },
    ]);
    const fine = await submit('quote-add', { jobId: 'job_1' }, 'add', {
      status: 'open',
      quantity: 0,
    });
    expect(fine.status).toBe(200);
  });
});

describe("the request's day", () => {
  it("sends the day in the trusted context's time zone with a panel that reads it", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T13:30:00.000Z'));
    const id = await addQuote({ status: 'open' });
    const answer = await submit('quote-edit', { recordId: id }, 'edit', { status: 'open' }, 1);
    // 13:30 UTC is already the next morning in Auckland.
    expect(panelOf(answer).now).toEqual({ today: '2026-12-06', timeZone: 'Pacific/Auckland' });
  });

  it('leaves it out of a panel that does not read it', async () => {
    const answer = await submit('quote-add', { jobId: 'job_1' }, 'add', { status: 'open' });
    expect(answer.status).toBe(200);
    expect(answer.body['panel']).not.toHaveProperty('now');
  });
});

/**
 * Feature-owned records on pages through host access classes (M2 slice 4, ADR-0016): reads,
 * lists, creates and updates of a feature's own collection, each decided by the page surface's
 * access class on the record's anchor, every request; deny by default; tenant, feature and
 * collection scoping; bounded lists; and forged runtime answers that never widen access.
 */

import { validateValue } from '@eachform/protocol';
import type {
  CollectionDefinition,
  FeatureStorage,
  PageResponse,
  ResolvedPanel,
  SubmitAuditEvent,
  UiTree,
} from '@eachform/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import { denied, MAX_DENIED_REASON } from './denied.ts';
import { resolveInstalledPanel, startFakeRuntime } from './fake-runtime.ts';
import type { FakeInstalledPanel, FakePage, FakeRuntime, PageCall } from './fake-runtime.ts';
import type { AccessAuthorizeArgs } from './registry.ts';
import { createEachformServer, featureStorage } from './server.ts';
import type { EachformServer } from './server.ts';
import { memoryStore } from './storage/memory.ts';
import type { MemoryStore } from './storage/memory.ts';
import { browserPost } from './test-phase2.ts';
import { captureLogger } from './testing.ts';
import type { CapturingLogger } from './testing.ts';

const FEATURE = 'equipment-like';

const ITEMS: CollectionDefinition = {
  version: 1,
  record: {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'state', 'jobId'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 120 },
      state: { type: 'string', enum: ['ok', 'broken'] },
      jobId: { type: 'string', maxLength: 128 },
    },
  },
  indexes: ['jobId', 'state'],
  maxRecordBytes: 4096,
  maxRecordsPerTenant: 1000,
  access: { class: 'job-anchored', anchor: 'jobId' },
};
const STORAGE: FeatureStorage = { protocol: 1, collections: { items: ITEMS } };

/** The job's items, and a form adding one anchored to the route's job. */
const ITEMS_TREE: UiTree = {
  protocol: 1,
  data: {
    view: { query: { collection: 'items', where: { jobId: { bind: 'slot.jobId' } } } },
  },
  root: {
    type: 'stack',
    children: [
      {
        type: 'list',
        items: { bind: 'data.view.items' },
        item: {
          type: 'link',
          label: 'Edit',
          page: 'item-edit',
          context: { recordId: { bind: 'item.id' } },
        },
      },
      {
        type: 'form',
        id: 'add',
        submit: { createRecord: { collection: 'items', set: { jobId: { bind: 'slot.jobId' } } } },
        children: [
          { type: 'input', inputType: 'text', name: 'name', label: 'Name', maxLength: 120 },
          {
            type: 'select',
            name: 'state',
            label: 'State',
            options: [
              { value: 'ok', label: 'OK' },
              { value: 'broken', label: 'Broken' },
            ],
          },
        ],
      },
    ],
  },
};

/** One item by the route's record id, with a form updating its state. */
const EDIT_TREE: UiTree = {
  protocol: 1,
  data: { item: { record: { collection: 'items', id: { bind: 'slot.recordId' } } } },
  root: {
    type: 'form',
    id: 'edit',
    submit: { saveRecord: { collection: 'items', id: { bind: 'slot.recordId' } } },
    children: [
      {
        type: 'select',
        name: 'state',
        label: 'State',
        value: { bind: 'data.item.body.state' },
        options: [
          { value: 'ok', label: 'OK' },
          { value: 'broken', label: 'Broken' },
        ],
      },
    ],
  },
};

/** Broken items across jobs (not anchored: each item is authorized for `read`). */
const BROKEN_TREE: UiTree = {
  protocol: 1,
  data: { view: { query: { collection: 'items', where: { state: 'broken' }, limit: 50 } } },
  root: {
    type: 'list',
    items: { bind: 'data.view.items' },
    item: { type: 'text', value: { bind: 'item.body.name' } },
  },
};

function installed(panelId: string, tree: UiTree): FakeInstalledPanel {
  return {
    feature: FEATURE,
    panelId,
    tree,
    storage: STORAGE,
    grantedCollections: ['items'],
    collectionOperations: { items: ['read', 'list', 'create', 'update'] },
  };
}

const PAGES: readonly FakePage[] = [
  { slug: 'items', title: 'Items', panel: installed('items', ITEMS_TREE) },
  { slug: 'item-edit', title: 'Edit item', panel: installed('item-edit', EDIT_TREE) },
  { slug: 'broken', title: 'Broken', panel: installed('broken', BROKEN_TREE) },
];

const SUPERVISOR: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'u_sup', roles: ['supervisor'] },
};
const TECHNICIAN: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'u_tech', roles: ['technician'] },
};
const VIEWER: TrustedContext = { tenantId: 'tenant-a', actor: { id: 'u_view', roles: ['viewer'] } };
const OTHER_TENANT: TrustedContext = {
  tenantId: 'tenant-b',
  actor: { id: 'u_sup_b', roles: ['supervisor'] },
};

/** Host job rules: job_1 open to all of tenant A, job_2 supervisors only, job_3 completed. */
function canAccessJob(args: AccessAuthorizeArgs): boolean {
  if (args.tenantId !== 'tenant-a') return false;
  if (args.anchor === null) return args.operation === 'list';
  const write = args.operation === 'create' || args.operation === 'update';
  switch (args.anchor) {
    case 'job_1':
      return true;
    case 'job_2':
      return args.actor.roles.includes('supervisor');
    case 'job_3':
      return !write;
    default:
      return false;
  }
}

let runtime: FakeRuntime;
let adapter: MemoryStore;
let capture: CapturingLogger;
let audits: SubmitAuditEvent[];
let session: TrustedContext;
let authorize: Mock<(args: AccessAuthorizeArgs) => unknown>;
let pages: (call: PageCall) => readonly FakePage[];
let eachform: EachformServer;

function build(withClasses = true): EachformServer {
  const server = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    runtime: runtime.config,
    resolveContext: () => session,
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    logger: capture.logger,
    slotRoute: { allowedOrigins: ['http://app.test'] },
    storage: adapter,
    onSubmitAudit: (event) => {
      validateValue('submit-audit-event', event);
      audits.push(event);
    },
  });
  server.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'A feature page under /custom/<slug>.',
    context: z.strictObject({
      jobId: z.string().min(1).max(128).optional(),
      recordId: z.string().min(1).max(64).optional(),
    }),
    permissions: ['jobs.read'],
    recordContext: 'recordId',
    ...(withClasses
      ? {
          accessClasses: {
            'job-anchored': {
              description: 'Records about a job follow the job.',
              anchor: { entity: 'job', context: 'jobId' },
              operations: ['read', 'list', 'create', 'update'],
              roles: { create: ['technician', 'supervisor'], update: ['technician', 'supervisor'] },
              // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
              authorize: (args) => authorize(args) as boolean,
            },
          },
        }
      : {}),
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
  capture = captureLogger();
  audits = [];
  session = SUPERVISOR;
  authorize = vi.fn<(args: AccessAuthorizeArgs) => unknown>(canAccessJob);
  pages = () => PAGES;
  runtime.pages = (call) => ('slug' in call ? pages(call) : PAGES);
  eachform = build();
});

async function page(
  slug: string,
  pageContext: Record<string, unknown>,
): Promise<PageResponse['page'] | undefined> {
  const result = await eachform.resolvePage(session, { surface: 'custom.page', slug, pageContext });
  return result.status === 'ok' ? result.page : undefined;
}

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function submit(
  slug: string,
  pageContext: Record<string, unknown>,
  formId: string,
  values: Record<string, unknown>,
  extra: Record<string, unknown> = {},
  pageId = slug,
): Promise<Answer> {
  const response = await eachform.handlePageSubmitRequest(
    browserPost('/api/eachform/page-submit', {
      surface: 'custom.page',
      slug,
      pageContext,
      feature: FEATURE,
      pageId,
      formId,
      values,
      idempotencyKey:
        typeof extra['idempotencyKey'] === 'string' ? extra['idempotencyKey'] : randomKey(),
      ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'idempotencyKey')),
    }),
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- route answers are JSON objects
  const body = JSON.parse(await response.text()) as Record<string, unknown>;
  return { status: response.status, body };
}

function randomKey(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function addItem(jobId: string, name: string, state = 'ok'): Promise<string> {
  const answer = await submit('items', { jobId }, 'add', { name, state });
  expect(answer).toMatchObject({ status: 200 });
  const id = audits.at(-1)?.record?.id;
  if (id === undefined) throw new Error('no record written');
  return id;
}

interface Item {
  readonly id: string;
  readonly version: number;
  readonly body: Record<string, unknown>;
}

function itemsOf(panel: unknown, key = 'view'): Item[] {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a resolved page panel
  const data = (panel as { data: Record<string, { items: Item[] }> }).data;
  return data[key]?.items ?? [];
}

async function names(): Promise<unknown[]> {
  return itemsOf((await page('broken', {}))?.panel).map((item) => item.body['name']);
}

function drops(): unknown[] {
  return capture.events
    .filter((event) => event.event === 'eachform.slot.panel_dropped')
    .map((event) => event.fields['reason']);
}

describe('authorized record pages', () => {
  it('creates a record anchored to the route context and lists it', async () => {
    const id = await addItem('job_1', 'Ladder');
    const shown = await page('items', { jobId: 'job_1' });
    const items = itemsOf(shown?.panel);
    expect(items.map((item) => [item.id, item.body])).toEqual([
      [id, { name: 'Ladder', state: 'ok', jobId: 'job_1' }],
    ]);
    expect(shown?.panel.data['view']).toMatchObject({ truncated: false });
    // Create, list and read decisions, each with the anchor (never browser input).
    const calls = authorize.mock.calls.map(([args]) => [args.operation, args.anchor]);
    expect(calls).toContainEqual(['create', 'job_1']);
    expect(calls).toContainEqual(['list', 'job_1']);
    expect(calls).toContainEqual(['read', 'job_1']);
    expect(audits.at(-1)).toMatchObject({
      slot: 'custom.page',
      page: 'items',
      feature: FEATURE,
      panelId: 'items',
      trigger: { kind: 'form', id: 'add' },
      record: { collection: 'items', id, version: 1 },
      outcome: 'written',
    });
  });

  it('updates a record with compare-and-set and keeps its anchor', async () => {
    const id = await addItem('job_1', 'Ladder');
    const shown = await page('item-edit', { recordId: id });
    expect(shown?.panel.data['item']).toMatchObject({ id, version: 1 });
    const answer = await submit(
      'item-edit',
      { recordId: id },
      'edit',
      { state: 'broken' },
      {
        expectedVersion: 1,
      },
    );
    expect(answer.status).toBe(200);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a submit-response panel
    expect((answer.body['panel'] as ResolvedPanel).data['item']).toMatchObject({
      version: 2,
      body: { name: 'Ladder', state: 'broken', jobId: 'job_1' },
    });
    expect(
      authorize.mock.calls.map(([args]) => [args.operation, args.anchor, args.recordId]),
    ).toContainEqual(['update', 'job_1', id]);

    // Stale version: 409 with the current record; nothing written.
    const stale = await submit(
      'item-edit',
      { recordId: id },
      'edit',
      { state: 'ok' },
      {
        expectedVersion: 1,
      },
    );
    expect(stale.status).toBe(409);
    expect(stale.body['code']).toBe('version_conflict');
    expect(stale.body['current']).toMatchObject({ version: 2, value: { state: 'broken' } });
  });

  it('replays a retried create instead of creating twice', async () => {
    const key = randomKey();
    const first = await submit(
      'items',
      { jobId: 'job_1' },
      'add',
      { name: 'Drill', state: 'ok' },
      {
        idempotencyKey: key,
      },
    );
    const again = await submit(
      'items',
      { jobId: 'job_1' },
      'add',
      { name: 'Drill', state: 'ok' },
      {
        idempotencyKey: key,
      },
    );
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(itemsOf(again.body['panel'])).toHaveLength(1);
    expect(audits.map((event) => event.outcome)).toEqual(['written', 'replayed']);
  });
});

describe('invalid and forged input', () => {
  it('refuses invalid records and fields the form does not have', async () => {
    const bad = await submit('items', { jobId: 'job_1' }, 'add', { name: 'x', state: 'exploded' });
    expect(bad.status).toBe(422);
    expect(bad.body['errors']).toEqual([{ field: 'state', message: 'Choose one of the options.' }]);
    // The anchor is not a field: the browser cannot set or move it.
    const anchor = await submit('items', { jobId: 'job_1' }, 'add', {
      name: 'x',
      state: 'ok',
      jobId: 'job_2',
    });
    expect(anchor.status).toBe(422);
    // The record schema still applies (empty name: minLength 1).
    const empty = await submit('items', { jobId: 'job_1' }, 'add', { name: '', state: 'ok' });
    expect(empty.status).toBe(422);
    expect(
      await featureStorage(eachform)
        ?.featureStore(SUPERVISOR, {
          id: FEATURE,
          storage: STORAGE,
          grantedCollections: ['items'],
        })
        .collection('items')
        .list(),
    ).toEqual({ records: [] });
    expect(audits.map((event) => [event.outcome, event.code])).toEqual([
      ['refused', 'invalid_values'],
      ['refused', 'invalid_values'],
      ['refused', 'invalid_values'],
    ]);
  });

  it('refuses an update without a version and a create with one', async () => {
    const id = await addItem('job_1', 'Ladder');
    const noVersion = await submit('item-edit', { recordId: id }, 'edit', { state: 'ok' });
    expect(noVersion.status).toBe(400);
    const nullVersion = await submit(
      'item-edit',
      { recordId: id },
      'edit',
      { state: 'ok' },
      {
        expectedVersion: null,
      },
    );
    expect(nullVersion.status).toBe(400);
    const create = await submit(
      'items',
      { jobId: 'job_1' },
      'add',
      { name: 'x', state: 'ok' },
      {
        expectedVersion: 1,
      },
    );
    expect(create.status).toBe(400);
  });

  it('answers a page id or feature the runtime does not resolve with 404', async () => {
    const wrongPage = await submit(
      'items',
      { jobId: 'job_1' },
      'add',
      { name: 'x', state: 'ok' },
      {},
      'item-edit',
    );
    expect(wrongPage.status).toBe(404);
  });

  it('never lets a forged record id, anchor, feature or collection widen access', async () => {
    session = SUPERVISOR;
    const secret = await addItem('job_2', 'Supervisor-only');
    session = TECHNICIAN;

    // A forged edit page pointing the technician at a job_2 record: read is decided on the
    // stored anchor, so the page is not found and the update is refused the same way.
    expect(await page('item-edit', { recordId: secret })).toBeUndefined();
    const update = await submit(
      'item-edit',
      { recordId: secret },
      'edit',
      { state: 'broken' },
      {
        expectedVersion: 1,
      },
    );
    expect(update.status).toBe(404);

    // A forged create anchor (the runtime substitutes job_2 whatever the route says).
    const forgedCreate = resolveInstalledPanel(installed('items', ITEMS_TREE), { jobId: 'job_1' });
    if (!forgedCreate?.forms?.['add']?.createRecord) throw new Error('no create');
    forgedCreate.forms['add'].createRecord.set['jobId'] = 'job_2';
    pages = () => [{ slug: 'items', title: 'Items', panel: forgedCreate }];
    const create = await submit('items', { jobId: 'job_1' }, 'add', {
      name: 'Sneaky',
      state: 'ok',
    });
    expect(create.status).toBe(403);

    // A forged feature: the same collection name under another feature is another store.
    session = SUPERVISOR;
    const forgedFeature = resolveInstalledPanel(installed('item-edit', EDIT_TREE), {
      recordId: secret,
    });
    if (!forgedFeature) throw new Error('no panel');
    pages = () => [
      { slug: 'item-edit', title: 'Edit', panel: { ...forgedFeature, feature: 'feature-b' } },
    ];
    expect(await page('item-edit', { recordId: secret })).toBeUndefined();

    // A forged collection without an access class (a read-only detail tree, which the protocol
    // accepts without one), or a class the surface does not register.
    const detail: ResolvedPanel = {
      ...forgedFeature,
      tree: {
        protocol: 1,
        data: { item: { record: { collection: 'items', id: { bind: 'slot.recordId' } } } },
        root: { type: 'text', value: { bind: 'data.item.body.name' } },
      },
    };
    delete detail.forms;
    for (const access of [undefined, { class: 'tenant-wide', anchor: 'jobId' }]) {
      const plain: CollectionDefinition = { ...ITEMS };
      delete plain.access;
      const panel: ResolvedPanel = {
        ...detail,
        collections: { items: access === undefined ? plain : { ...plain, access } },
      };
      pages = () => [{ slug: 'item-edit', title: 'Edit', panel }];
      // oxlint-disable-next-line no-await-in-loop -- sequential cases
      expect(await page('item-edit', { recordId: secret })).toBeUndefined();
    }
    expect(drops()).toEqual(
      expect.arrayContaining([
        'record_unauthorized',
        'not_found',
        'collection_without_access',
        'access_class_unknown',
      ]),
    );
  });
});

describe('a reason the host gives', () => {
  it('is one line, cut at a word when long, and never empty', () => {
    expect(denied(' a\tb ').reason).toBe('a b');
    const long = denied('word '.repeat(80)).reason;
    expect(long.length).toBeLessThanOrEqual(MAX_DENIED_REASON);
    expect(long.endsWith('word…')).toBe(true);
    expect(() => denied(' \n ')).toThrow(TypeError);
  });
});

describe('access class decisions', () => {
  it('refuses an actor without a role for the operation', async () => {
    session = VIEWER;
    // The viewer may list and read job_1's items, so the page renders, but cannot create.
    expect(await page('items', { jobId: 'job_1' })).toBeDefined();
    const answer = await submit('items', { jobId: 'job_1' }, 'add', { name: 'x', state: 'ok' });
    expect(answer.status).toBe(403);
    expect(answer.body['code']).toBe('forbidden');
    expect(audits.at(-1)).toMatchObject({ outcome: 'refused', code: 'forbidden', page: 'items' });
    // Roles are checked before the host rule runs.
    expect(authorize.mock.calls.some(([args]) => args.operation === 'create')).toBe(false);
  });

  it('hides a page whose anchor the actor may not access, and refuses writes on it', async () => {
    session = TECHNICIAN;
    expect(await page('items', { jobId: 'job_2' })).toBeUndefined();
    const answer = await submit('items', { jobId: 'job_2' }, 'add', { name: 'x', state: 'ok' });
    expect(answer.status).toBe(404);
    // A completed job: readable, not writable.
    expect(await page('items', { jobId: 'job_3' })).toBeDefined();
    const write = await submit('items', { jobId: 'job_3' }, 'add', { name: 'x', state: 'ok' });
    expect(write.status).toBe(403);
    expect(write.body['detail']).toBe('This request is not allowed.');
  });

  it('says the host’s reason for a refusal it explained', async () => {
    session = TECHNICIAN;
    authorize.mockImplementation((args) =>
      args.anchor === 'job_3' && args.operation === 'create'
        ? denied('This job is  completed,\nso nothing new can be added to it.')
        : canAccessJob(args),
    );
    const write = await submit('items', { jobId: 'job_3' }, 'add', { name: 'x', state: 'ok' });
    expect(write.status).toBe(403);
    expect(write.body).toMatchObject({
      code: 'forbidden',
      detail: 'This job is completed, so nothing new can be added to it.',
    });
    // A plain object is not a reason: still the generic refusal.
    authorize.mockImplementation((args) =>
      args.operation === 'create' ? { reason: 'not branded' } : canAccessJob(args),
    );
    const plain = await submit('items', { jobId: 'job_1' }, 'add', { name: 'x', state: 'ok' });
    expect(plain.body['detail']).toBe('This request is not allowed.');
  });

  it('keeps another tenant out of the records', async () => {
    const id = await addItem('job_1', 'Ladder');
    session = OTHER_TENANT;
    // Even if the runtime served tenant B the same pages, the store is per tenant and the
    // host rule refuses: nothing is listed, the record page is not found.
    expect(await page('item-edit', { recordId: id })).toBeUndefined();
    expect(await page('items', { jobId: 'job_1' })).toBeUndefined();
    const answer = await submit(
      'item-edit',
      { recordId: id },
      'edit',
      { state: 'broken' },
      {
        expectedVersion: 1,
      },
    );
    expect(answer.status).toBe(404);
  });

  it('applies a role or access change on the next request', async () => {
    session = SUPERVISOR;
    await addItem('job_1', 'Open', 'broken');
    await addItem('job_2', 'Restricted', 'broken');
    expect(await names()).toEqual(['Open', 'Restricted']);
    // Downgraded: the next list keeps only what the technician may read.
    session = TECHNICIAN;
    expect(await names()).toEqual(['Open']);
    // The host rule changes (job_1 no longer accessible): gone on the next request too.
    authorize.mockImplementation((args) => canAccessJob(args) && args.anchor !== 'job_1');
    expect(await names()).toEqual([]);
  });

  it('denies record pages when the surface registers no access class', async () => {
    eachform = build(false);
    expect(await page('items', { jobId: 'job_1' })).toBeUndefined();
    expect(drops()).toContain('access_class_unknown');
  });

  it('fails closed when the host rule throws', async () => {
    authorize.mockImplementation(() => {
      throw new Error('db down');
    });
    expect(await page('items', { jobId: 'job_1' })).toBeUndefined();
    expect(drops()).toContain('record_authorize_failed');
  });
});

describe('bounded lists', () => {
  it('returns at most the query limit, in creation order, and says it is truncated', async () => {
    for (let index = 0; index < 55; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- creation order matters
      await addItem('job_1', `Item ${String(index).padStart(2, '0')}`, 'broken');
    }
    authorize.mockClear();
    const shown = await page('broken', {});
    const items = itemsOf(shown?.panel);
    expect(items).toHaveLength(50);
    expect(shown?.panel.data['view']).toMatchObject({ truncated: true });
    // Ordered by (createdAt, id).
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- listed records carry createdAt
    const order = (items as unknown as { id: string; createdAt: string }[]).map(
      (item) => `${item.createdAt} ${item.id}`,
    );
    expect(order).toEqual(order.toSorted());
    // One list decision and one read decision per anchor, not per record.
    expect(authorize.mock.calls.map(([args]) => [args.operation, args.anchor])).toEqual([
      ['list', null],
      ['read', 'job_1'],
    ]);
    const anchored = await page('items', { jobId: 'job_1' });
    expect(itemsOf(anchored?.panel)).toHaveLength(20);
    expect(anchored?.panel.data['view']).toMatchObject({ truncated: true });
  });
});

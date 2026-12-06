/**
 * A slot's access classes (Studio "Add something here"): a panel in a slot lists a feature's own
 * records anchored to the slot context through the class, exactly as a page does, with the
 * class's roles and `authorize` on every request; a slot without classes still refuses lists;
 * creating stays on pages; and the catalog offers such a slot to plans.
 */

import { validateValue } from '@eachform/protocol';
import type {
  CollectionDefinition,
  FeatureStorage,
  SlotResponse,
  SubmitAuditEvent,
  UiTree,
} from '@eachform/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import { startFakeRuntime } from './fake-runtime.ts';
import type { FakeInstalledPanel, FakePage, FakeRuntime } from './fake-runtime.ts';
import type { AccessAuthorizeArgs, AccessClassOptions } from './registry.ts';
import { createEachformServer } from './server.ts';
import type { EachformServer } from './server.ts';
import { memoryStore } from './storage/memory.ts';
import type { MemoryStore } from './storage/memory.ts';
import { browserPost } from './test-phase2.ts';
import { captureLogger } from './testing.ts';
import type { CapturingLogger } from './testing.ts';

const FEATURE = 'studio-tenant-0198000000007000800000000000beef';
const SLOT = 'job.details.sidebar';

const KIT: CollectionDefinition = {
  version: 1,
  record: {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'jobId'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 120 },
      jobId: { type: 'string', maxLength: 128 },
    },
  },
  indexes: ['jobId'],
  maxRecordBytes: 4096,
  maxRecordsPerTenant: 1000,
  access: { class: 'job-anchored', anchor: 'jobId' },
};
const STORAGE: FeatureStorage = { protocol: 1, collections: { kit: KIT } };

/** The panel a plan lowers for the sidebar: this job's kit. */
const PANEL_TREE: UiTree = {
  protocol: 1,
  data: { view: { query: { collection: 'kit', where: { jobId: { bind: 'slot.jobId' } } } } },
  root: {
    type: 'list',
    items: { bind: 'data.view.items' },
    item: { type: 'text', value: { bind: 'item.body.name' } },
  },
};

/** The feature's page that adds kit to a job (creating stays on pages). */
const ADD_TREE: UiTree = {
  protocol: 1,
  data: {},
  root: {
    type: 'form',
    id: 'add',
    submit: { createRecord: { collection: 'kit', set: { jobId: { bind: 'slot.jobId' } } } },
    children: [{ type: 'input', inputType: 'text', name: 'name', label: 'Name', maxLength: 120 }],
  },
};

function installed(panelId: string, tree: UiTree): FakeInstalledPanel {
  return {
    feature: FEATURE,
    panelId,
    tree,
    storage: STORAGE,
    grantedCollections: ['kit'],
    collectionOperations: { kit: ['read', 'list', 'create'] },
  };
}

const PAGES: readonly FakePage[] = [
  { slug: 'add-kit', title: 'Add kit', panel: installed('add-kit', ADD_TREE) },
];

const SUPERVISOR: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'u_sup', roles: ['supervisor'] },
};
const TECHNICIAN: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'u_tech', roles: ['technician'] },
};
const OTHER_TENANT: TrustedContext = {
  tenantId: 'tenant-b',
  actor: { id: 'u_sup_b', roles: ['supervisor'] },
};

/** Host job rules: job_1 open to tenant A, job_2 supervisors only. */
function canAccessJob(args: AccessAuthorizeArgs): boolean {
  if (args.tenantId !== 'tenant-a' || args.anchor === null) return false;
  if (args.anchor === 'job_1') return true;
  return args.anchor === 'job_2' && args.actor.roles.includes('supervisor');
}

let runtime: FakeRuntime;
let adapter: MemoryStore;
let capture: CapturingLogger;
let audits: SubmitAuditEvent[];
let session: TrustedContext;
let authorize: Mock<(args: AccessAuthorizeArgs) => unknown>;

function jobAnchored(): Readonly<Record<string, AccessClassOptions>> {
  return {
    'job-anchored': {
      description: 'Records about a job follow the job.',
      anchor: { entity: 'job', context: 'jobId' },
      operations: ['read', 'list', 'create'],
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
      authorize: (args) => authorize(args) as boolean,
    },
  };
}

function build(slotClasses: boolean): EachformServer {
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
      audits.push(event);
    },
  });
  const JobRef = z.strictObject({ jobId: z.string().min(1).max(128) });
  server.slot(SLOT, {
    version: '1.0.0',
    description: 'Sidebar of the job page.',
    context: JobRef,
    permissions: ['jobs.read'],
    ...(slotClasses ? { accessClasses: jobAnchored(), catalog: { authorable: true } } : {}),
  });
  server.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'A feature page under /custom/<slug>.',
    context: z.strictObject({ jobId: z.string().min(1).max(128).optional() }),
    permissions: ['jobs.read'],
    accessClasses: jobAnchored(),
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

let eachform: EachformServer;

beforeEach(() => {
  runtime.reset();
  adapter = memoryStore();
  capture = captureLogger();
  audits = [];
  session = SUPERVISOR;
  authorize = vi.fn<(args: AccessAuthorizeArgs) => unknown>(canAccessJob);
  runtime.pages = () => PAGES;
  runtime.panels = () => [installed('kit', PANEL_TREE)];
  eachform = build(true);
});

async function addKit(jobId: string, name: string): Promise<void> {
  const response = await eachform.handlePageSubmitRequest(
    browserPost('/api/eachform/page-submit', {
      surface: 'custom.page',
      slug: 'add-kit',
      pageContext: { jobId },
      feature: FEATURE,
      pageId: 'add-kit',
      formId: 'add',
      values: { name },
      idempotencyKey: crypto.randomUUID().replaceAll('-', ''),
    }),
  );
  expect(response.status).toBe(200);
}

async function sidebar(jobId: string): Promise<SlotResponse['panels']> {
  const response = await eachform.handleSlotRequest(
    browserPost('/api/eachform/slots', { slot: SLOT, slotContext: { jobId } }),
  );
  expect(response.status).toBe(200);
  const body: SlotResponse = JSON.parse(await response.text());
  validateValue('slot-response', body);
  return body.panels;
}

function names(panels: SlotResponse['panels']): unknown[] {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a resolved list panel
  const view = panels[0]?.data['view'] as { items: { body: { name: string } }[] } | undefined;
  return view?.items.map((item) => item.body.name) ?? [];
}

function drops(): unknown[] {
  return capture.events
    .filter((event) => event.event === 'eachform.slot.panel_dropped')
    .map((event) => event.fields['reason']);
}

describe('a slot with access classes', () => {
  it('lists the records anchored to the slot context, through the class', async () => {
    await addKit('job_1', 'Ladder');
    await addKit('job_1', 'Multimeter');
    await addKit('job_2', 'Crane');
    expect(new Set(names(await sidebar('job_1')))).toEqual(new Set(['Ladder', 'Multimeter']));
    // The class decided the list for the slot, with the anchor from the slot context.
    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({
        surface: SLOT,
        operation: 'list',
        anchor: 'job_1',
        tenantId: 'tenant-a',
        feature: FEATURE,
        collection: 'kit',
      }),
    );
  });

  it('asks the class on every request: a refused actor gets no panel', async () => {
    await addKit('job_2', 'Crane');
    expect(names(await sidebar('job_2'))).toEqual(['Crane']);
    session = TECHNICIAN;
    expect(await sidebar('job_2')).toEqual([]);
    expect(drops()).toEqual(['record_unauthorized']);
  });

  it('never shows another tenant’s records', async () => {
    await addKit('job_1', 'Ladder');
    session = OTHER_TENANT;
    expect(await sidebar('job_1')).toEqual([]);
  });

  it('keeps creating records on pages', async () => {
    runtime.panels = () => [installed('add-kit', ADD_TREE)];
    expect(await sidebar('job_1')).toEqual([]);
    expect(drops()).toEqual(['creates_not_allowed_in_slot']);
  });

  it('refuses a collection whose class the slot does not have', async () => {
    const other: FeatureStorage = {
      protocol: 1,
      collections: { kit: { ...KIT, access: { class: 'tenant-wide', anchor: 'jobId' } } },
    };
    runtime.panels = () => [{ ...installed('kit', PANEL_TREE), storage: other }];
    expect(await sidebar('job_1')).toEqual([]);
    expect(drops()).toEqual(['access_class_unknown']);
  });

  it('is offered to plans, with its classes in the catalog', () => {
    const { catalog } = eachform.exportCatalog();
    expect(catalog.capabilities[`slot:${SLOT}`]?.authorable).toBe(true);
    expect(Object.keys(catalog.storage?.surfaces[SLOT]?.accessClasses ?? {})).toEqual([
      'job-anchored',
    ]);
  });
});

describe('a slot without access classes', () => {
  beforeEach(() => {
    eachform = build(false);
  });

  it('still refuses a panel that lists records', async () => {
    expect(await sidebar('job_1')).toEqual([]);
    expect(drops()).toEqual(['queries_not_allowed_in_slot']);
  });

  it('is not offered to plans', () => {
    const { catalog } = eachform.exportCatalog();
    expect(catalog.capabilities[`slot:${SLOT}`]?.authorable).toBe(false);
    expect(catalog.storage?.surfaces[SLOT]).toBeUndefined();
  });
});

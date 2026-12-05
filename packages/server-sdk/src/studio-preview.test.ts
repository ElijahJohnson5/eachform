/**
 * Live read-only draft previews on the host's side (E4, ADR-0030): a draft page's data is read
 * as the admin through the host's own resources and access classes, only authorable resources
 * and only installed collections, with a store that cannot write and logs without values.
 */

import type { CollectionDefinition, FeatureStorage, UiTree } from '@eachform/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import type { AccessAuthorizeArgs } from './registry.ts';
import { createEachformServer, featureStorage } from './server.ts';
import type { EachformServer } from './server.ts';
import { memoryStore } from './storage/memory.ts';
import type { StudioPreviewPage, StudioPreviewRequest } from './studio-preview.ts';
import { captureLogger } from './testing.ts';
import type { CapturingLogger } from './testing.ts';

const FEATURE = 'loaner-tools';
const ADMIN: TrustedContext = { tenantId: 'tenant-a', actor: { id: 'u_admin', roles: ['admin'] } };
const SECRET_TOOL = 'Ladder 7 (blue)';
const SECRET_JOB = 'Roof inverter swap at 12 Elm';

const LOANS: CollectionDefinition = {
  version: 1,
  record: {
    type: 'object',
    additionalProperties: false,
    required: ['tool', 'jobId'],
    properties: {
      tool: { type: 'string', minLength: 1, maxLength: 120 },
      jobId: { type: 'string', maxLength: 128 },
    },
  },
  indexes: ['jobId'],
  maxRecordBytes: 2048,
  maxRecordsPerTenant: 1000,
  access: { class: 'job-anchored', anchor: 'jobId' },
};
const INSTALLED: FeatureStorage = { protocol: 1, collections: { toolLoans: LOANS } };

const LOANS_TREE: UiTree = {
  protocol: 1,
  data: {
    job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } },
    loans: { query: { collection: 'toolLoans', where: { jobId: { bind: 'slot.jobId' } } } },
  },
  root: {
    type: 'stack',
    children: [
      { type: 'text', value: { bind: 'data.job.title' } },
      {
        type: 'list',
        items: { bind: 'data.loans.items' },
        item: { type: 'text', value: { bind: 'item.body.tool' } },
      },
      {
        type: 'form',
        id: 'lend',
        submit: {
          createRecord: { collection: 'toolLoans', set: { jobId: { bind: 'slot.jobId' } } },
        },
        children: [{ type: 'input', inputType: 'text', name: 'tool', label: 'Tool' }],
      },
    ],
  },
};

const PAGE: StudioPreviewPage = {
  feature: FEATURE,
  id: 'job-tool-loans',
  slug: 'job-tool-loans',
  title: 'Tools on loan',
  surface: 'custom.page',
  audience: ['supervisor', 'admin'],
  tree: LOANS_TREE,
};

let session: TrustedContext | null;
let capture: CapturingLogger;
let eachform: EachformServer;
let jobsGet: ReturnType<typeof vi.fn<() => { title: string }>>;
let access: ReturnType<typeof vi.fn<(args: AccessAuthorizeArgs) => boolean>>;

function build(): EachformServer {
  const server = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    resolveContext: () => session,
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    logger: capture.logger,
    slotRoute: { allowedOrigins: ['http://app.test'] },
    storage: memoryStore(),
  });
  server.resource('jobs.get', {
    version: '1.0.0',
    description: 'One job.',
    input: z.strictObject({ jobId: z.string() }),
    output: z.strictObject({ title: z.string() }),
    permissions: ['jobs.read'],
    authorize: ({ input, tenantId }) => tenantId === 'tenant-a' && input.jobId === 'job_1',
    resolve: () => jobsGet(),
    catalog: { authorable: true },
  });
  server.resource('jobs.billing', {
    version: '1.0.0',
    description: 'Billing of a job (not authorable).',
    input: z.strictObject({ jobId: z.string() }),
    output: z.strictObject({ total: z.number() }),
    permissions: ['jobs.read'],
    authorize: () => true,
    resolve: () => ({ total: 1 }),
  });
  server.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'A feature page under /custom/<slug>.',
    context: z.strictObject({ jobId: z.string().min(1).max(128).optional() }),
    permissions: ['jobs.read'],
    resources: ['jobs.get', 'jobs.billing'],
    accessClasses: {
      'job-anchored': {
        description: 'Records about a job follow the job.',
        anchor: { entity: 'job', context: 'jobId' },
        operations: ['read', 'list', 'create', 'update'],
        authorize: (args) => access(args),
      },
    },
    authorize: () => true,
  });
  return server;
}

function request(over: Partial<StudioPreviewRequest> = {}): StudioPreviewRequest {
  return {
    request: new Request('http://app.test/api/eachform/studio/authoring'),
    author: ADMIN,
    page: PAGE,
    pageContext: { jobId: 'job_1' },
    installed: INSTALLED,
    signal: new AbortController().signal,
    ...over,
  };
}

async function seed(): Promise<void> {
  const store = featureStorage(eachform)?.featureStore(ADMIN, {
    id: FEATURE,
    storage: INSTALLED,
    grantedCollections: ['toolLoans'],
  });
  await store?.collection('toolLoans').create('loan_1', { tool: SECRET_TOOL, jobId: 'job_1' });
  await store?.collection('toolLoans').create('loan_2', { tool: 'Other job', jobId: 'job_2' });
}

beforeEach(async () => {
  session = ADMIN;
  capture = captureLogger();
  jobsGet = vi.fn<() => { title: string }>(() => ({ title: SECRET_JOB }));
  access = vi.fn<(args: AccessAuthorizeArgs) => boolean>(
    (args) => args.anchor === null || args.anchor === 'job_1',
  );
  eachform = build();
  await seed();
});

describe('studioPreview', () => {
  it('reads the draft page as the admin: the resource and the installed records', async () => {
    const result = await eachform.studioPreview(request());
    expect(result).toMatchObject({
      kind: 'ok',
      page: {
        slug: 'job-tool-loans',
        title: 'Tools on loan',
        panel: {
          feature: FEATURE,
          panelId: 'job-tool-loans',
          data: {
            job: { title: SECRET_JOB },
            loans: { items: [{ id: 'loan_1', body: { tool: SECRET_TOOL } }], truncated: false },
          },
        },
      },
    });
    expect(access).toHaveBeenCalledWith(
      expect.objectContaining({ actor: ADMIN.actor, operation: 'list', collection: 'toolLoans' }),
    );
    // Logged by reason only: no value of the live data, ever.
    const logged = JSON.stringify(capture.events);
    expect(logged).toContain('eachform.studio.preview_served');
    expect(logged).not.toContain(SECRET_TOOL);
    expect(logged).not.toContain(SECRET_JOB);
  });

  it('lists nothing for a collection only the draft has, and reads no record of it', async () => {
    const result = await eachform.studioPreview(request({ installed: null }));
    expect(result).toMatchObject({
      kind: 'ok',
      page: { panel: { data: { loans: { items: [], truncated: false } } } },
    });
    const record: UiTree = {
      protocol: 1,
      data: { loan: { record: { collection: 'toolLoans', id: { bind: 'slot.jobId' } } } },
      root: { type: 'text', value: { bind: 'data.loan.body.tool' } },
    };
    expect(
      await eachform.studioPreview(request({ installed: null, page: { ...PAGE, tree: record } })),
    ).toEqual({ kind: 'not_found' });
  });

  it('refuses a resource the catalog does not mark authorable, before calling it', async () => {
    const billing: UiTree = {
      protocol: 1,
      data: { bill: { resource: 'jobs.billing', input: { jobId: { bind: 'slot.jobId' } } } },
      root: { type: 'text', value: { bind: 'data.bill.total' } },
    };
    expect(await eachform.studioPreview(request({ page: { ...PAGE, tree: billing } }))).toEqual({
      kind: 'refused',
      code: 'resource_not_authorable',
    });
  });

  it('is the same not-found when the host says no, and never falls back to anything', async () => {
    // `authorize` of the resource refuses job_2.
    expect(await eachform.studioPreview(request({ pageContext: { jobId: 'job_2' } }))).toEqual({
      kind: 'not_found',
    });
    // An unknown surface, a context the surface refuses.
    expect(
      await eachform.studioPreview(request({ page: { ...PAGE, surface: 'other.page' } })),
    ).toEqual({ kind: 'not_found' });
    expect(await eachform.studioPreview(request({ pageContext: { other: 'x' } }))).toEqual({
      kind: 'not_found',
    });
    // The page's audience leaves admins out.
    expect(
      await eachform.studioPreview(request({ page: { ...PAGE, audience: ['technician'] } })),
    ).toEqual({ kind: 'not_found' });
  });

  it('answers only the Studio author: another session or a non-admin is refused', async () => {
    session = { tenantId: 'tenant-a', actor: { id: 'u_other', roles: ['admin'] } };
    expect(await eachform.studioPreview(request())).toEqual({ kind: 'context_changed' });
    session = { tenantId: 'tenant-a', actor: { id: 'u_admin', roles: ['technician'] } };
    expect(await eachform.studioPreview(request())).toEqual({ kind: 'context_changed' });
    session = null;
    expect(await eachform.studioPreview(request())).toEqual({ kind: 'context_changed' });
    expect(jobsGet).not.toHaveBeenCalled();
  });

  it('refuses a tree the protocol does not accept', async () => {
    expect(
      await eachform.studioPreview(request({ page: { ...PAGE, tree: { protocol: 1 } } })),
    ).toEqual({ kind: 'refused', code: 'invalid_tree' });
  });
});

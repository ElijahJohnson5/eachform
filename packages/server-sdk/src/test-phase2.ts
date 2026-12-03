/**
 * Shared fixtures for this package's Phase 2 tests (record sources, the submit route): an
 * inspection form backed by feature storage, a host action and a button, served by the public
 * fake runtime. Test-only; not exported from the package.
 */

import { vi } from 'vitest';
import type { Mock } from 'vitest';
import { z } from 'zod';

import type { ActionAuditEvent } from './actions.ts';
import type { TrustedContext } from './context.ts';
import { startFakeRuntime } from './fake-runtime.ts';
import type { FakeRuntime } from './fake-runtime.ts';
import { adapterRecordPort } from './feature-store.ts';
import type { RecordScope } from './feature-store.ts';
import type { JsonObject } from './json-data.ts';
import type { CollectionDeclaration, DraftResolvedPanel, DraftUiTree } from './phase2-draft.ts';
import type { ActionCallArgs, ActionRunArgs, ResourceCallArgs } from './registry.ts';
import { createAdaptiveServer } from './server.ts';
import type { AdaptiveServer, AdaptiveServerOptions } from './server.ts';
import { memoryStorage } from './test-memory-storage.ts';
import type { MemoryStorage } from './test-memory-storage.ts';
import { captureLogger } from './testing.ts';
import type { CapturingLogger } from './testing.ts';

export const ORIGIN = 'http://app.test';
export const FEATURE = 'installation-compliance';
export const PANEL_ID = 'inspection-panel';
export const SLOT = 'job.details.sidebar';
export const TENANT_A: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'user-1', roles: ['technician'] },
};
export const TENANT_B: TrustedContext = {
  tenantId: 'tenant-b',
  actor: { id: 'user-9', roles: ['technician'] },
};

export const INSPECTIONS: CollectionDeclaration = {
  version: 1,
  record: {
    type: 'object',
    additionalProperties: false,
    required: ['photos', 'wiring'],
    properties: {
      photos: { type: 'boolean' },
      wiring: { type: 'boolean' },
      notes: { type: 'string', maxLength: 200 },
      result: { type: 'string', enum: ['pass', 'fail'] },
      count: { type: 'integer', minimum: 0, maximum: 100 },
    },
  },
  maxRecordBytes: 1024,
};

export const FORM = {
  type: 'form',
  id: 'inspection',
  submitLabel: 'Save inspection',
  submit: {
    saveRecord: { collection: 'inspections', id: { bind: 'slot.jobId' } },
    thenAction: {
      name: 'jobs.recordInspection',
      input: {
        jobId: { bind: 'slot.jobId' },
        complete: { bind: 'form.photos' },
        source: 'panel',
      },
    },
  },
  children: [
    {
      type: 'checkbox',
      name: 'photos',
      label: 'Photos taken',
      value: { bind: 'data.inspection.photos' },
    },
    {
      type: 'checkbox',
      name: 'wiring',
      label: 'Wiring checked',
      value: { bind: 'data.inspection.wiring' },
    },
    { type: 'input', name: 'notes', label: 'Notes', inputType: 'text', maxLength: 200 },
    { type: 'input', name: 'count', label: 'Count', inputType: 'number', min: 0, max: 100 },
    {
      type: 'select',
      name: 'result',
      label: 'Result',
      options: [
        { value: 'pass', label: 'Pass' },
        { value: 'fail', label: 'Fail' },
      ],
    },
  ],
} as const;

export const BUTTON = {
  type: 'button',
  id: 'request-review',
  label: 'Request review',
  action: 'jobs.requestReview',
  input: { jobId: { bind: 'slot.jobId' }, status: { bind: 'data.job.status' } },
  confirm: 'Ask a supervisor to review this job?',
} as const;

export const TREE: DraftUiTree = {
  protocol: 1,
  data: {
    job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } },
    inspection: { record: { collection: 'inspections', id: { bind: 'slot.jobId' } } },
  },
  root: {
    type: 'stack',
    children: [{ type: 'text', value: { bind: 'data.job.status' } }, FORM, BUTTON],
  },
};

/**
 * The resolved panel the runtime sends for `jobId` (bindings substituted). `overrides` may hold
 * anything (also invalid panels, for negative tests): the fake validates what it sends.
 */
export function formPanel(
  jobId = 'job_1',
  overrides: Readonly<Record<string, unknown>> = {},
): DraftResolvedPanel {
  const panel: DraftResolvedPanel = JSON.parse(
    JSON.stringify({
      feature: FEATURE,
      panelId: PANEL_ID,
      tree: TREE,
      data: {
        job: { resource: 'jobs.get', input: { jobId } },
        inspection: { record: { collection: 'inspections', id: jobId } },
      },
      collections: { inspections: INSPECTIONS },
      ...overrides,
    }),
  );
  return panel;
}

const RecordInspectionInput: z.ZodType<RecordInput> = z.strictObject({
  jobId: z.string().max(64),
  complete: z.boolean(),
  source: z.string(),
});
const ReviewInput: z.ZodType<ReviewInputValue> = z.strictObject({
  jobId: z.string(),
  status: z.string(),
});

type JobArgs = ResourceCallArgs<{ jobId: string }>;
interface RecordInput {
  jobId: string;
  complete: boolean;
  source: string;
}
interface ReviewInputValue {
  jobId: string;
  status: string;
}
type RecordArgs = ActionCallArgs<RecordInput>;
type RecordRunArgs = ActionRunArgs<RecordInput, undefined, unknown>;
type ReviewRunArgs = ActionRunArgs<ReviewInputValue, undefined, unknown>;

export interface Phase2Fixture {
  readonly runtime: FakeRuntime;
  readonly storage: MemoryStorage;
  readonly capture: CapturingLogger;
  readonly audits: ActionAuditEvent[];
  readonly server: AdaptiveServer;
  /** Mutable per test: what `resolveContext` returns. */
  session: TrustedContext | null;
  readonly authorizeJob: Mock<(args: JobArgs) => unknown>;
  readonly resolveJob: Mock<(args: JobArgs) => unknown>;
  readonly authorizeRecord: Mock<(args: RecordArgs) => unknown>;
  readonly runRecord: Mock<(args: RecordRunArgs) => unknown>;
  readonly authorizeReview: Mock<(args: ActionCallArgs<unknown>) => unknown>;
  readonly runReview: Mock<(args: ReviewRunArgs) => unknown>;
  /** Writes a record as the SDK would, for tenant/feature `scope`. */
  seed(value: JsonObject, scope?: Partial<RecordScope>, id?: string): Promise<number>;
  close(): Promise<void>;
}

export interface FixtureOptions {
  readonly server?: Partial<AdaptiveServerOptions>;
  /** Slot action allowlist. Default both actions. */
  readonly slotActions?: readonly string[];
}

export async function phase2Fixture(options: FixtureOptions = {}): Promise<Phase2Fixture> {
  const runtime = await startFakeRuntime();
  const storage = memoryStorage();
  const capture = captureLogger();
  const audits: ActionAuditEvent[] = [];
  const authorizeJob = vi.fn<(args: JobArgs) => unknown>(() => true);
  const resolveJob = vi.fn<(args: JobArgs) => unknown>(({ input }) => ({
    id: input.jobId,
    status: 'in_progress',
  }));
  const authorizeRecord = vi.fn<(args: RecordArgs) => unknown>(() => true);
  const runRecord = vi.fn<(args: RecordRunArgs) => unknown>(() => ({ recorded: true }));
  const authorizeReview = vi.fn<(args: ActionCallArgs<unknown>) => unknown>(() => true);
  const runReview = vi.fn<(args: ReviewRunArgs) => unknown>(() => ({ requested: true }));

  const state: { session: TrustedContext | null } = { session: TENANT_A };

  const server = createAdaptiveServer({
    appId: 'app_fieldservice',
    environment: 'development',
    runtime: runtime.config,
    resolveContext: () => state.session,
    permissions: {
      'jobs.read': { description: 'Read jobs' },
      'inspections.write': { description: 'Record inspections' },
      'jobs.review': { description: 'Request reviews' },
    },
    slotRoute: { allowedOrigins: [ORIGIN] },
    storage,
    onAudit: (event) => {
      audits.push(event);
    },
    logger: capture.logger,
    ...options.server,
  });
  server.resource('jobs.get', {
    version: '1.0.0',
    description: 'One job by id.',
    input: z.strictObject({ jobId: z.string().max(64) }),
    output: z.strictObject({ id: z.string(), status: z.string() }),
    permissions: ['jobs.read'],
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    authorize: (args) => authorizeJob(args) as boolean,
    resolve: (args) => resolveJob(args),
  });
  server.action('jobs.recordInspection', {
    version: '1.0.0',
    description: 'Records a verified inspection completion in host tables.',
    input: RecordInspectionInput,
    output: z.strictObject({ recorded: z.boolean() }),
    permissions: ['inspections.write'],
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    authorize: (args) => authorizeRecord(args) as boolean,
    run: (args) => runRecord(args),
    timeoutMs: 500,
  });
  server.action('jobs.requestReview', {
    version: '1.0.0',
    description: 'Asks a supervisor to review a job.',
    input: ReviewInput,
    output: z.strictObject({ requested: z.boolean() }),
    permissions: ['jobs.review'],
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
    authorize: (args) => authorizeReview(args) as boolean,
    run: (args) => runReview(args),
  });
  server.slot(SLOT, {
    version: '1.0.0',
    description: 'Sidebar of the job details page.',
    context: z.strictObject({ jobId: z.string().max(64) }),
    permissions: ['jobs.read', 'inspections.write', 'jobs.review'],
    resources: ['jobs.get'],
    actions: [...(options.slotActions ?? ['jobs.recordInspection', 'jobs.requestReview'])],
  });
  const fixture: Phase2Fixture = {
    runtime,
    storage,
    capture,
    audits,
    get session() {
      return state.session;
    },
    set session(value) {
      state.session = value;
    },
    authorizeJob,
    resolveJob,
    authorizeRecord,
    runRecord,
    authorizeReview,
    runReview,
    server,
    async seed(value, scope = {}, id = 'job_1') {
      const port = adapterRecordPort(storage);
      const recordScope: RecordScope = {
        appId: 'app_fieldservice',
        environment: 'development',
        tenantId: TENANT_A.tenantId,
        feature: FEATURE,
        ...scope,
      };
      const current = await port.get(recordScope, 'inspections', id);
      const result = await port.put(
        recordScope,
        'inspections',
        id,
        value,
        current?.version ?? null,
        'seed',
      );
      if (!result.ok) throw new Error('seed conflict');
      return result.record.version;
    },
    close: () => runtime.close(),
  };

  runtime.panels = () => [formPanel()];
  return fixture;
}

/** A same-origin browser POST. */
export function browserPost(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-adaptive-request': '1',
      'sec-fetch-site': 'same-origin',
      origin: ORIGIN,
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

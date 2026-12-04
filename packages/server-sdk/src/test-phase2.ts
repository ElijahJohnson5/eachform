/**
 * Shared fixtures for this package's Phase 2 tests (record sources, the submit route): an
 * inspection form backed by feature storage, a host action and a button, served by the public
 * fake runtime as canonical `slot-resolution` panels. Test-only; not exported from the package.
 */

import { validateValue } from '@eachform/protocol';
import type {
  ActionAuditEvent,
  ButtonNode,
  CollectionDefinition,
  FeatureStorage,
  FormNode,
  ResolvedPanel,
  SubmitAuditEvent,
  UiTree,
} from '@eachform/protocol';
import { vi } from 'vitest';
import type { Mock } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import { resolveInstalledPanel, startFakeRuntime } from './fake-runtime.ts';
import type { FakeInstalledPanel, FakeRuntime } from './fake-runtime.ts';
import type { JsonObject } from './json-data.ts';
import type {
  ActionCallArgs,
  ActionRunArgs,
  RecordAuthorizeArgs,
  ResourceCallArgs,
  SlotRecordOptions,
} from './registry.ts';
import { createEachformServer, featureStorage } from './server.ts';
import type { EachformServer, EachformServerOptions } from './server.ts';
import type { StorageAdapter } from './storage/adapter.ts';
import { memoryStore } from './storage/memory.ts';
import type { MemoryStore } from './storage/memory.ts';
import { captureLogger } from './testing.ts';
import type { CapturingLogger } from './testing.ts';

export const ORIGIN = 'http://app.test';
export const APP_ID = 'app_fieldservice';
export const ENVIRONMENT = 'development';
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

export const INSPECTIONS: CollectionDefinition = {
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
  indexes: ['result'],
  maxRecordBytes: 1024,
  maxRecordsPerTenant: 1000,
};

export const STORAGE: FeatureStorage = { protocol: 1, collections: { inspections: INSPECTIONS } };

export const FORM: FormNode = {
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
      value: { bind: 'data.inspection.body.photos' },
    },
    {
      type: 'checkbox',
      name: 'wiring',
      label: 'Wiring checked',
      value: { bind: 'data.inspection.body.wiring' },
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
};

export const BUTTON: ButtonNode = {
  type: 'button',
  id: 'request-review',
  label: 'Request review',
  action: 'jobs.requestReview',
  input: { jobId: { bind: 'slot.jobId' }, status: { bind: 'data.job.status' } },
  confirm: 'Ask a supervisor to review this job?',
};

export const TREE: UiTree = {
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

/** The feature's panel as installed (the fake resolves it per call, like the runtime). */
export const INSTALLED: FakeInstalledPanel = {
  feature: FEATURE,
  panelId: PANEL_ID,
  tree: TREE,
  storage: STORAGE,
  grantedCollections: ['inspections'],
};

/**
 * The canonical panel the runtime sends for `jobId`. `overrides` may hold anything (also invalid
 * panels, for negative tests): the fake validates what it sends.
 */
export function formPanel(
  jobId = 'job_1',
  overrides: Readonly<Record<string, unknown>> = {},
): ResolvedPanel {
  const resolved = resolveInstalledPanel(INSTALLED, { jobId });
  if (!resolved) throw new Error(`${jobId} is not a record id`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the fake validates it
  return JSON.parse(JSON.stringify({ ...resolved, ...overrides })) as ResolvedPanel;
}

/** A memory store whose next `get`/`commit` can fail, and that counts commits. */
export interface FaultyStore extends StorageAdapter {
  readonly inner: MemoryStore;
  failNext: 'get' | 'commit' | undefined;
  /** While `true`, every commit fails (a storage outage). */
  failCommits: boolean;
  readonly commits: number;
  /** Every key and its decoded JSON value, in key order. */
  dump(): Promise<Map<string, unknown>>;
}

export function faultyStore(inner: MemoryStore = memoryStore()): FaultyStore {
  let commits = 0;
  const store: FaultyStore = {
    inner,
    failNext: undefined,
    failCommits: false,
    get commits() {
      return commits;
    },
    get(key) {
      if (store.failNext === 'get') {
        store.failNext = undefined;
        return Promise.reject(new Error('storage down'));
      }
      return inner.get(key);
    },
    commit(ops) {
      if (store.failCommits) return Promise.reject(new Error('storage down'));
      if (store.failNext === 'commit') {
        store.failNext = undefined;
        return Promise.reject(new Error('storage down'));
      }
      commits += 1;
      return inner.commit(ops);
    },
    scan: (prefix, options) => inner.scan(prefix, options),
    async dump() {
      const out = new Map<string, unknown>();
      for (const key of inner.keys()) {
        // oxlint-disable-next-line no-await-in-loop -- test helper, order matters
        const entry = await inner.get(key);
        if (entry) out.set(key, JSON.parse(new TextDecoder().decode(entry.value)));
      }
      return out;
    },
  };
  return store;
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
  readonly storage: FaultyStore;
  readonly capture: CapturingLogger;
  /** Every audit event, each validated as a protocol `action-audit-event`. */
  readonly audits: ActionAuditEvent[];
  /** Every submit audit event, each validated as a protocol `submit-audit-event`. */
  readonly submitAudits: SubmitAuditEvent[];
  readonly server: EachformServer;
  /** Mutable per test: what `resolveContext` returns. */
  session: TrustedContext | null;
  readonly authorizeJob: Mock<(args: JobArgs) => unknown>;
  /**
   * The slot's `records.authorize`. By default the host's job rule: the record keyed by a job id
   * is accessible exactly when `authorizeJob` allows that job for the actor.
   */
  readonly authorizeRecords: Mock<(args: RecordAuthorizeArgs<unknown>) => unknown>;
  readonly resolveJob: Mock<(args: JobArgs) => unknown>;
  readonly authorizeRecord: Mock<(args: RecordArgs) => unknown>;
  readonly runRecord: Mock<(args: RecordRunArgs) => unknown>;
  readonly authorizeReview: Mock<(args: ActionCallArgs<unknown>) => unknown>;
  readonly runReview: Mock<(args: ReviewRunArgs) => unknown>;
  /**
   * Writes a record through the server's feature store, as a form would (actor `seed`), for
   * tenant A and the panel's feature unless `scope` says otherwise. Returns its version.
   */
  seed(
    body: JsonObject,
    scope?: { readonly tenantId?: string; readonly feature?: string },
    id?: string,
  ): Promise<number>;
  close(): Promise<void>;
}

export interface FixtureOptions {
  readonly server?: Partial<EachformServerOptions>;
  /** Slot action allowlist. Default both actions. */
  readonly slotActions?: readonly string[];
  /** `null`: the slot has no `records` option (record panels are dropped). */
  readonly slotRecords?: null;
  /**
   * The slot's `records.collections` allowlist. Default `{ [FEATURE]: ['inspections'] }`;
   * `null`: none (`authorizeRecords` sees every feature the runtime resolves).
   */
  readonly recordCollections?: SlotRecordOptions<unknown>['collections'] | null;
}

export async function phase2Fixture(options: FixtureOptions = {}): Promise<Phase2Fixture> {
  const runtime = await startFakeRuntime();
  const storage = faultyStore();
  const capture = captureLogger();
  const audits: ActionAuditEvent[] = [];
  const submitAudits: SubmitAuditEvent[] = [];
  const authorizeJob = vi.fn<(args: JobArgs) => unknown>(() => true);
  const resolveJob = vi.fn<(args: JobArgs) => unknown>(({ input }) => ({
    id: input.jobId,
    status: 'in_progress',
  }));
  const authorizeRecords = vi.fn<(args: RecordAuthorizeArgs<unknown>) => unknown>((args) =>
    authorizeJob({
      tenantId: args.tenantId,
      actor: args.actor,
      context: args.context,
      host: undefined,
      input: { jobId: args.id },
      feature: args.feature,
      slot: args.slot,
      traceId: args.traceId,
      signal: args.signal,
    }),
  );
  const authorizeRecord = vi.fn<(args: RecordArgs) => unknown>(() => true);
  const runRecord = vi.fn<(args: RecordRunArgs) => unknown>(() => ({ recorded: true }));
  const authorizeReview = vi.fn<(args: ActionCallArgs<unknown>) => unknown>(() => true);
  const runReview = vi.fn<(args: ReviewRunArgs) => unknown>(() => ({ requested: true }));

  const state: { session: TrustedContext | null } = { session: TENANT_A };

  const server = createEachformServer({
    appId: APP_ID,
    environment: ENVIRONMENT,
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
      validateValue('action-audit-event', event);
      audits.push(event);
    },
    onSubmitAudit: (event) => {
      validateValue('submit-audit-event', event);
      submitAudits.push(event);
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
    ...(options.slotRecords === null
      ? {}
      : {
          records: {
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
            authorize: (args) => authorizeRecords(args) as boolean,
            ...(options.recordCollections === null
              ? {}
              : { collections: options.recordCollections ?? { [FEATURE]: ['inspections'] } }),
          },
        }),
  });
  const fixture: Phase2Fixture = {
    runtime,
    storage,
    capture,
    audits,
    submitAudits,
    get session() {
      return state.session;
    },
    set session(value) {
      state.session = value;
    },
    authorizeJob,
    authorizeRecords,
    resolveJob,
    authorizeRecord,
    runRecord,
    authorizeReview,
    runReview,
    server,
    async seed(body, scope = {}, id = 'job_1') {
      const service = featureStorage(server);
      if (!service) throw new Error('the fixture server has no storage');
      const store = service
        .featureStore(
          { tenantId: scope.tenantId ?? TENANT_A.tenantId, actor: { id: 'seed', roles: [] } },
          { id: scope.feature ?? FEATURE, storage: STORAGE },
        )
        .collection('inspections');
      const current = await store.get(id);
      const written = await store.save(id, body, { expectedVersion: current?.version ?? null });
      return written.version;
    },
    close: () => runtime.close(),
  };

  runtime.panels = () => [INSTALLED];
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

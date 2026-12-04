// The canonical Phase 2 flow across the SDKs and the real runtime binary (P2-I): the server SDK
// resolves a slot through `target/debug/eachform-runtime` loaded with the Phase 2 test bundle
// (`crates/runtime/tests/fixtures/phase2-local`: a record-backed inspection form calling
// `jobs.recordInspection`, a `jobs.requestApproval` button; tenant-a installed, tenant-d
// installed without the action grants, tenant-b nothing), stores records in a real SQLite
// adapter, and the React SDK's browser client sends and parses every request and answer, so
// each side checks the other's documents against the protocol.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

import { validateValue } from '@eachform/protocol';
import type { ActionAuditEvent, SlotResponse } from '@eachform/protocol';
import { createBrowserClient } from '@eachform/react';
import type { EachformBrowserClient, FormSubmission } from '@eachform/react';
import { createEachformServer, jsonSchema } from '@eachform/server';
import type { EachformServer, TrustedContext } from '@eachform/server';
import { sqliteStore } from '@eachform/server/storage/sqlite';
import type { SqliteStore } from '@eachform/server/storage/sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const BINARY = `${REPO}target/debug/eachform-runtime`;
const CONFIG = `${REPO}crates/runtime/tests/fixtures/phase2-local/adaptive.local.json`;
const ORIGIN = 'http://app.e2e.test';
const SLOT = 'job.details.sidebar';
const FEATURE = 'installation-compliance';
const PANEL_ID = 'inspection-panel';

const USERS: Readonly<Record<string, TrustedContext>> = {
  tech: { tenantId: 'tenant-a', actor: { id: 'user-a1', roles: ['technician'] } },
  techTwo: { tenantId: 'tenant-a', actor: { id: 'user-a2', roles: ['technician'] } },
  other: { tenantId: 'tenant-b', actor: { id: 'user-b1', roles: ['technician'] } },
  noGrants: { tenantId: 'tenant-d', actor: { id: 'user-d1', roles: ['technician'] } },
};

// The process mode builds the binary (`mise run e2e`); the compose mode does not, so this file
// needs the binary and is skipped without it (the reason is printed).
const available = existsSync(BINARY);
if (!available) console.warn(`phase2.e2e.ts skipped: ${BINARY} is missing (cargo build)`);

let runtime: ChildProcess | undefined;
let storage: SqliteStore;
let server: EachformServer;
let dir: string;
const audits: ActionAuditEvent[] = [];
const recorded: { jobId: string; complete: boolean; actor: string }[] = [];
const approvals: { jobId: string; valueCents: number }[] = [];

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

async function waitForRuntime(url: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- polling
      const health: unknown = await (await fetch(`${url}/v1/health`)).json();
      if (typeof health === 'object' && health !== null && 'installationState' in health) {
        if (health.installationState === 'known') return;
      }
    } catch {
      // not listening yet
    }
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`the runtime at ${url} did not load ${CONFIG}`);
}

/** The host app: the contract the bundle needs, its resolver and actions, SQLite storage. */
function hostServer(runtimeUrl: string, keyId: string, secret: string): EachformServer {
  const eachform = createEachformServer({
    appId: 'app_01JDQ7Z8V4K2M9N3P5R7T9W1XY',
    environment: 'development',
    runtime: { url: runtimeUrl, keyId, secret },
    // The session: a test header stands in for the host's cookie. Never the body.
    resolveContext: (request) => USERS[request.headers.get('x-test-user') ?? ''] ?? null,
    slotRoute: { allowedOrigins: [ORIGIN] },
    permissions: {
      'jobs.read': { description: 'Read job details of the current tenant.' },
      'inspections.write': { description: 'Record inspection evidence through the host action.' },
      'approvals.request': { description: 'Ask a supervisor to approve a job.' },
    },
    storage,
    onAudit: (event) => {
      validateValue('action-audit-event', event);
      audits.push(event);
    },
  });
  const JobRef = jsonSchema({
    type: 'object',
    additionalProperties: false,
    required: ['jobId'],
    properties: { jobId: { type: 'string', minLength: 1, maxLength: 128 } },
  });
  eachform.resource('jobs.get', {
    version: '1.0.0',
    description: 'One job of the current tenant.',
    input: JobRef,
    output: jsonSchema({
      type: 'object',
      additionalProperties: false,
      required: ['id', 'kind', 'valueCents', 'status'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 128 },
        kind: { enum: ['commercial', 'standard'] },
        valueCents: { type: 'integer', minimum: 0 },
        status: { type: 'string' },
      },
    }),
    permissions: ['jobs.read'],
    // The host's own rule: only jobs of the caller's tenant exist for it.
    authorize: ({ input, tenantId }) => input.jobId.startsWith(`${tenantId}-`),
    resolve: ({ input }) => ({
      id: input.jobId,
      kind: 'commercial',
      valueCents: 750_000,
      status: 'in_progress',
    }),
  });
  eachform.action('jobs.recordInspection', {
    version: '1.0.0',
    description: 'Records a verified inspection completion in host tables.',
    input: jsonSchema({
      type: 'object',
      additionalProperties: false,
      required: ['jobId', 'complete'],
      properties: {
        jobId: { type: 'string', minLength: 1, maxLength: 128 },
        complete: { type: 'boolean' },
      },
    }),
    output: jsonSchema({
      type: 'object',
      additionalProperties: false,
      required: ['recorded'],
      properties: { recorded: { type: 'boolean' } },
    }),
    permissions: ['inspections.write'],
    authorize: ({ actor }) => actor.roles.includes('technician'),
    run: ({ input, actor }) => {
      recorded.push({ jobId: input.jobId, complete: input.complete, actor: actor.id });
      return { recorded: true };
    },
  });
  eachform.action('jobs.requestApproval', {
    version: '1.0.0',
    description: 'Asks a supervisor to approve a job.',
    input: jsonSchema({
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', minLength: 1, maxLength: 128 },
        valueCents: { type: 'integer', minimum: 0 },
      },
    }),
    output: jsonSchema({
      type: 'object',
      additionalProperties: false,
      required: ['requested'],
      properties: { requested: { type: 'boolean' } },
    }),
    permissions: ['approvals.request'],
    authorize: () => true,
    run: ({ input }) => {
      approvals.push({ jobId: input.jobId, valueCents: input.valueCents ?? 0 });
      return { requested: true };
    },
  });
  eachform.slot(SLOT, {
    version: '1.0.0',
    description: 'Sidebar of the job details page.',
    context: JobRef,
    permissions: ['jobs.read', 'inspections.write', 'approvals.request'],
    resources: ['jobs.get'],
    actions: ['jobs.recordInspection', 'jobs.requestApproval'],
    // Every record read and write is the host's decision (ADR-0012): the same job rule as
    // `jobs.get`, and only the inspection collection of this feature.
    records: {
      authorize: ({ tenantId, id }) => id.startsWith(`${tenantId}-`),
      collections: { [FEATURE]: ['inspections'] },
    },
  });
  return eachform;
}

/** What a browser sends to the host for `user`: same origin, the session header. */
function browserFetch(user: string): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const request = new Request(new URL(url, ORIGIN), {
      ...init,
      headers: {
        ...Object.fromEntries(new Headers(init?.headers).entries()),
        origin: ORIGIN,
        'sec-fetch-site': 'same-origin',
        'x-test-user': user,
      },
    });
    const path = new URL(request.url).pathname;
    if (path === '/api/eachform/slots') return server.handleSlotRequest(request);
    if (path === '/api/eachform/submit') return server.handleSubmitRequest(request);
    return new Response('not found', { status: 404 });
  };
}

function client(user: string): EachformBrowserClient {
  return createBrowserClient({ fetch: browserFetch(user), retryDelayMs: 0 });
}

const sidebar = (jobId: string) => ({ slot: SLOT, slotContext: { jobId } });
const origin = (jobId: string) => ({ ...sidebar(jobId), feature: FEATURE, panelId: PANEL_ID });

/** The slot as the browser receives it, validated by the browser client and the protocol. */
async function panels(user: string, jobId: string): Promise<SlotResponse['panels']> {
  const response = await client(user).fetchSlot(sidebar(jobId));
  validateValue('slot-response', response);
  return response.panels;
}

async function submitForm(
  user: string,
  jobId: string,
  values: Record<string, unknown>,
  expectedVersion: number | null,
) {
  const browser = client(user);
  if (!browser.submitForm) throw new Error('the browser client cannot submit');
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test values are JSON
  const json = values as FormSubmission['values'];
  return browser.submitForm({
    ...origin(jobId),
    formId: 'inspection',
    values: json,
    expectedVersion,
  });
}

describe.skipIf(!available)('Phase 2: SDKs and the real runtime', () => {
  beforeAll(async () => {
    dir = `${REPO}target/e2e-phase2/${randomBytes(4).toString('hex')}`;
    mkdirSync(dir, { recursive: true });
    storage = sqliteStore({ path: `${dir}/eachform.db` });
    const port = await freePort();
    const keyId = 'p2-e2e';
    const secret = randomBytes(32).toString('hex');
    runtime = spawn(BINARY, ['serve', '--config', CONFIG, '--listen', `127.0.0.1:${port}`], {
      env: { PATH: process.env['PATH'] ?? '', EACHFORM_RUNTIME_KEYS: `${keyId}:${secret}` },
      stdio: ['ignore', process.env['E2E_VERBOSE'] === '1' ? 'inherit' : 'ignore', 'pipe'],
    });
    runtime.stderr?.on('data', (chunk: Buffer) => {
      if (process.env['E2E_VERBOSE'] === '1') process.stderr.write(`[runtime] ${chunk.toString()}`);
    });
    const url = `http://127.0.0.1:${port}`;
    await waitForRuntime(url);
    server = hostServer(url, keyId, secret);
  });

  afterAll(() => {
    runtime?.kill('SIGTERM');
    storage?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    audits.length = 0;
    recorded.length = 0;
    approvals.length = 0;
  });

  it('resolves the slot with a record source: the record binds null, then the whole record', async () => {
    const [panel, ...rest] = await panels('tech', 'tenant-a-job-1');
    expect(rest).toEqual([]);
    expect(panel).toMatchObject({ feature: FEATURE, panelId: PANEL_ID });
    expect(panel?.data).toEqual({
      job: { id: 'tenant-a-job-1', kind: 'commercial', valueCents: 750_000, status: 'in_progress' },
      inspection: null,
    });
    // Phase 1 members only: no collections, forms or actions reach the browser.
    expect(Object.keys(panel ?? {}).toSorted()).toEqual([
      'data',
      'diagnosticId',
      'feature',
      'panelId',
      'tree',
    ]);
  });

  it('submits a form: creates the record (CAS from null), runs the action, refreshes the panel', async () => {
    const outcome = await submitForm(
      'tech',
      'tenant-a-job-2',
      { photos: true, wiring: true, notes: 'All good', result: 'pass', readingVolts: 230.5 },
      null,
    );
    expect(outcome.kind).toBe('ok');
    const panel = outcome.kind === 'ok' ? outcome.panel : undefined;
    expect(panel?.data['inspection']).toMatchObject({
      id: 'tenant-a-job-2',
      version: 1,
      updatedBy: 'user-a1',
      body: { photos: true, wiring: true, notes: 'All good', result: 'pass', readingVolts: 230.5 },
    });
    expect(recorded).toEqual([{ jobId: 'tenant-a-job-2', complete: true, actor: 'user-a1' }]);
    expect(audits).toMatchObject([
      {
        tenantId: 'tenant-a',
        actorId: 'user-a1',
        action: 'jobs.recordInspection',
        outcome: 'succeeded',
        trigger: {
          feature: FEATURE,
          slot: SLOT,
          panelId: PANEL_ID,
          kind: 'form',
          id: 'inspection',
        },
      },
    ]);
    // The next render binds the stored record; an update passes its version back.
    const [again] = await panels('tech', 'tenant-a-job-2');
    expect(again?.data['inspection']).toMatchObject({ version: 1 });
    const updated = await submitForm('tech', 'tenant-a-job-2', { photos: true, wiring: false }, 1);
    expect(updated.kind === 'ok' ? updated.panel?.data['inspection'] : undefined).toMatchObject({
      version: 2,
      body: { photos: true, wiring: false },
    });
  });

  it('answers a stale version with 409 and the current record, and runs nothing', async () => {
    await submitForm('tech', 'tenant-a-job-3', { photos: true, wiring: true }, null);
    await submitForm('techTwo', 'tenant-a-job-3', { photos: false, wiring: true }, 1);
    recorded.length = 0;
    const stale = await submitForm('tech', 'tenant-a-job-3', { photos: true, wiring: false }, 1);
    expect(stale.kind).toBe('conflict');
    if (stale.kind !== 'conflict') return;
    expect(stale.current).toEqual({ version: 2, value: { photos: false, wiring: true } });
    expect(stale.problem).toMatchObject({ status: 409, code: 'version_conflict' });
    expect(stale.problem.panel?.data['inspection']).toMatchObject({ version: 2 });
    expect(recorded).toEqual([]);
  });

  it('answers invalid values with 422 and field errors, and writes nothing', async () => {
    const missing = await submitForm('tech', 'tenant-a-job-4', { photos: true }, null);
    expect(missing.kind).toBe('rejected');
    if (missing.kind !== 'rejected') return;
    expect(missing.problem).toMatchObject({ status: 422, code: 'invalid_values' });
    expect(missing.problem.fieldErrors).toEqual([{ field: 'wiring', message: expect.any(String) }]);
    const tooLong = await submitForm(
      'tech',
      'tenant-a-job-4',
      { photos: true, wiring: true, notes: 'x'.repeat(201) },
      null,
    );
    expect(tooLong.kind === 'rejected' ? tooLong.problem.fieldErrors : undefined).toEqual([
      { field: 'notes', message: expect.any(String) },
    ]);
    const [panel] = await panels('tech', 'tenant-a-job-4');
    expect(panel?.data['inspection']).toBeNull();
    expect(recorded).toEqual([]);
  });

  it('presses a button: the action input comes from the SDK-resolved data, never the browser', async () => {
    const browser = client('tech');
    if (!browser.pressButton) throw new Error('the browser client cannot press buttons');
    const outcome = await browser.pressButton({
      ...origin('tenant-a-job-5'),
      buttonId: 'request-approval',
    });
    expect(outcome.kind).toBe('ok');
    expect(approvals).toEqual([{ jobId: 'tenant-a-job-5', valueCents: 750_000 }]);
    expect(audits.map((event) => [event.outcome, event.trigger?.kind])).toEqual([
      ['succeeded', 'button'],
    ]);
  });

  it('replays a retried attempt with the same idempotency key: one write, one action run', async () => {
    const body = JSON.stringify({
      ...origin('tenant-a-job-6'),
      formId: 'inspection',
      values: { photos: true, wiring: true },
      expectedVersion: null,
      idempotencyKey: randomBytes(16).toString('hex'),
    });
    const post = () =>
      browserFetch('tech')('/api/eachform/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-adaptive-request': '1' },
        body,
      });
    const first = await post();
    const replay = await post();
    expect([first.status, replay.status]).toEqual([200, 200]);
    const answers: unknown[] = [await first.json(), await replay.json()];
    for (const answer of answers) validateValue('submit-response', answer);
    // The same refreshed panel (each render has its own diagnosticId): version 1, written once.
    expect(answers[1]).toMatchObject({
      panel: { data: { inspection: { version: 1, body: { photos: true, wiring: true } } } },
    });
    expect(answers[0]).toMatchObject({ panel: { data: { inspection: { version: 1 } } } });
    expect(recorded).toHaveLength(1);
    expect(audits.map((event) => event.outcome)).toEqual(['succeeded', 'replayed']);
  });

  it('keeps tenants apart: no panel, no submit and no record for another tenant', async () => {
    await submitForm('tech', 'tenant-a-job-7', { photos: true, wiring: true }, null);
    // tenant-b has no installation; tenant-d lacks the action grants, so the runtime withholds.
    expect(await panels('other', 'tenant-a-job-7')).toEqual([]);
    expect(await panels('noGrants', 'tenant-d-job-7')).toEqual([]);
    const foreign = await submitForm(
      'other',
      'tenant-a-job-7',
      { photos: false, wiring: false },
      1,
    );
    expect(foreign.kind === 'rejected' ? foreign.problem.status : foreign.kind).toBe(404);
    // tenant-a's own user cannot reach another tenant's job through the slot context either.
    const crossJob = await submitForm(
      'tech',
      'tenant-b-job-1',
      { photos: true, wiring: true },
      null,
    );
    expect(crossJob.kind === 'rejected' ? crossJob.problem.status : crossJob.kind).toBe(404);
    // Every stored key belongs to tenant-a.
    const keys = (await storage.scan('adaptive/v1/', { limit: 500 })).items.map((item) => item.key);
    const tenants = new Set(
      keys.filter((key) => !key.includes('/_schema/')).map((key) => key.split('/')[4]),
    );
    expect([...tenants]).toEqual(['tenant-a']);
  });
});

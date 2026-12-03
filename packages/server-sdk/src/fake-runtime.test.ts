// The public fake runtime (`@adaptive/server/testing`) must authenticate like the real runtime,
// or host tests would pass against something the SDK would reject (or accept) in production.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { parseDocument } from '@adaptive/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { decisions, startFakeRuntime } from './fake-runtime.ts';
import type { FakeRuntime } from './fake-runtime.ts';
import { createAdaptiveServer } from './server.ts';
import type { AdaptiveServer, GuardHook } from './server.ts';
import { decodeSecret, generateNonce, signedHeaders } from './signing.ts';
import { deadlines, deferred } from './test-clock.ts';
import { FEATURE, INSPECTIONS, INSTALLED, PANEL_ID, TREE, formPanel } from './test-phase2.ts';
import { COMPLETION_INPUT_SCHEMA, TENANT_A, captureLogger, completionInput } from './testing.ts';

let runtime: FakeRuntime;
let adaptive: AdaptiveServer;
let guard: GuardHook<unknown>;

function serverFor(config: FakeRuntime['config']): AdaptiveServer {
  const server = createAdaptiveServer({
    appId: 'app_1',
    environment: 'development',
    runtime: config,
    logger: captureLogger().logger,
    resolveContext: () => TENANT_A,
    slotRoute: { allowedOrigins: ['https://app.example'] },
    permissions: { 'jobs.read': { description: 'Read jobs.' } },
  });
  server.slot('job.details.sidebar', {
    version: '1.0.0',
    description: 'Sidebar.',
    context: { type: 'object', properties: { jobId: { type: 'string' } } },
    permissions: ['jobs.read'],
  });
  return server;
}

beforeEach(async () => {
  runtime = await startFakeRuntime();
  adaptive = serverFor(runtime.config);
  guard = adaptive.hook('job.beforeComplete', {
    version: '1.0.0',
    description: 'Fake runtime test hook.',
    input: COMPLETION_INPUT_SCHEMA,
    mode: 'guard',
    failurePolicy: 'deny',
    deadlineMs: 100,
  });
});

afterEach(async () => {
  await runtime.close();
});

/** POSTs `body` to the fake, signed with `secret` (hex), optionally reusing a nonce. */
async function signedPost(
  path: string,
  body: string,
  options: { secret?: string; nonce?: string } = {},
): Promise<Response> {
  const bytes = new TextEncoder().encode(body);
  const headers = signedHeaders(
    runtime.keyId,
    decodeSecret(options.secret ?? runtime.secret),
    'POST',
    path,
    bytes,
    Date.now(),
    options.nonce ?? generateNonce(),
  );
  return fetch(`${runtime.url}${path}`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: bytes,
  });
}

describe('guard decisions', () => {
  it('allows by default and records the envelope the SDK sent', async () => {
    const decision = await guard.evaluate(completionInput(), { context: TENANT_A });
    expect(decision.allowed).toBe(true);
    expect(runtime.calls).toEqual([
      {
        hook: 'job.beforeComplete',
        hookVersion: '1.0.0',
        context: {
          appId: 'app_1',
          environment: 'development',
          tenantId: 'tenant-a',
          actor: { id: 'user_1', roles: ['technician'] },
          traceId: decision.traceId,
        },
        input: completionInput(),
      },
    ]);
  });

  it('answers each call with the decision the test picks', async () => {
    runtime.decide = () => decisions.denied('Add photos', { reasonCode: 'photos.missing' });
    expect(await guard.evaluate(completionInput(), { context: TENANT_A })).toMatchObject({
      outcome: 'denied',
      reasons: [{ feature: 'test-feature', reasonCode: 'photos.missing', message: 'Add photos' }],
    });
    runtime.decide = () => decisions.unavailable('timeout');
    expect(await guard.evaluate(completionInput(), { context: TENANT_A })).toMatchObject({
      outcome: 'unavailable',
      source: 'runtime',
      unavailable: { kind: 'timeout' },
    });
    runtime.decide = () => decisions.status(503, 'installation_state_unknown');
    expect(await guard.evaluate(completionInput(), { context: TENANT_A })).toMatchObject({
      outcome: 'unavailable',
      source: 'sdk',
      unavailable: { kind: 'runtime_rejected' },
      detail: 'HTTP 503 (authenticated: installation_state_unknown)',
    });
    // `delayMs` holds the answer (1 s of real time); the SDK's 100 ms deadline passes on the
    // manual clock while it is held, so the timeout never depends on machine speed.
    const reached = deferred();
    runtime.decide = () => {
      reached.resolve();
      return { ...decisions.allowed(), delayMs: 1000 };
    };
    const slow = guard.evaluate(completionInput(), { context: TENANT_A });
    await reached.promise;
    deadlines().advance(100);
    expect(await slow).toMatchObject({
      unavailable: { kind: 'timeout' },
    });
  });

  it('decides per call from the envelope', async () => {
    runtime.decide = (call) =>
      call.context.tenantId === 'tenant-a' ? decisions.denied('no') : decisions.allowed();
    const other = { ...TENANT_A, tenantId: 'tenant-b' };
    expect((await guard.evaluate(completionInput(), { context: TENANT_A })).allowed).toBe(false);
    expect((await guard.evaluate(completionInput(), { context: other })).allowed).toBe(true);
  });

  it('reset() clears calls and restores the defaults', async () => {
    runtime.decide = () => decisions.denied('no');
    runtime.impostor = true;
    await guard.evaluate(completionInput(), { context: TENANT_A });
    runtime.reset();
    expect(runtime.calls).toEqual([]);
    expect((await guard.evaluate(completionInput(), { context: TENANT_A })).allowed).toBe(true);
  });
});

describe('authentication, like the runtime', () => {
  it('refuses a request signed with another secret: 401, unrecorded, not MACed', async () => {
    const response = await signedPost('/v1/evaluate-guard', '{}', { secret: 'ab'.repeat(32) });
    expect(response.status).toBe(401);
    expect(response.headers.get('x-adaptive-response-signature')).toBeNull();
    expect(await response.text()).toBe('');
    expect(runtime.calls).toEqual([]);

    const wrongKey = serverFor({ ...runtime.config, secret: 'cd'.repeat(32) });
    const hook = wrongKey.hook('job.beforeComplete', {
      version: '1.0.0',
      description: 'x',
      input: COMPLETION_INPUT_SCHEMA,
      mode: 'guard',
      failurePolicy: 'deny',
      deadlineMs: 100,
    });
    expect(await hook.evaluate(completionInput(), { context: TENANT_A })).toMatchObject({
      allowed: false,
      unavailable: { kind: 'runtime_rejected' },
      detail: 'HTTP 401 (not authenticated)',
    });
  });

  it('refuses a replayed nonce', async () => {
    const nonce = generateNonce();
    expect((await signedPost('/v1/evaluate-guard', '{}', { nonce })).status).toBe(400);
    expect((await signedPost('/v1/evaluate-guard', '{}', { nonce })).status).toBe(401);
  });

  it('MACs its 400 for an invalid envelope, so the SDK can trust the error code', async () => {
    const response = await signedPost('/v1/evaluate-guard', '{"protocol":1}');
    expect(response.status).toBe(400);
    expect(response.headers.get('x-adaptive-response-signature')).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(await response.json()).toEqual({ error: 'invalid_document' });
  });

  it('answers health unauthenticated and unknown paths with 404', async () => {
    const health = await fetch(`${runtime.url}/v1/health`);
    expect(await health.json()).toMatchObject({ status: 'ok', installationState: 'known' });
    expect((await fetch(`${runtime.url}/v1/other`)).status).toBe(404);
  });

  it('impostor mode: an answer without the key is unauthenticated, never allowed', async () => {
    runtime.impostor = true;
    expect(await guard.evaluate(completionInput(), { context: TENANT_A })).toMatchObject({
      allowed: false,
      unavailable: { kind: 'unauthenticated_response' },
    });
    expect((await slotRequest()).status).toBe(503);
  });
});

function slotRequest(): Promise<Response> {
  return adaptive.handleSlotRequest(
    new Request('https://app.example/api/adaptive/slots', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-adaptive-request': '1',
        origin: 'https://app.example',
      },
      body: JSON.stringify({ slot: 'job.details.sidebar', slotContext: { jobId: 'job_1' } }),
    }),
  );
}

describe('slots', () => {
  it('records slot calls and returns the panels the test picks (none by default)', async () => {
    const request = slotRequest;
    expect(await (await request()).json()).toEqual({ panels: [] });
    expect(runtime.slotCalls).toMatchObject([
      { slot: 'job.details.sidebar', slotVersion: '1.0.0', slotContext: { jobId: 'job_1' } },
    ]);
    runtime.panels = () => [
      {
        feature: 'hello',
        panelId: 'greeting',
        tree: {
          protocol: 1,
          data: {},
          root: { type: 'text', value: 'Hello' },
        },
        data: {},
      },
    ];
    expect(await (await request()).json()).toMatchObject({
      panels: [{ feature: 'hello', panelId: 'greeting' }],
    });
  });
});

function resolveSlot(jobId: unknown): Promise<Response> {
  return signedPost(
    '/v1/resolve-slot',
    JSON.stringify({
      protocol: 1,
      slot: 'job.details.sidebar',
      slotVersion: '1.0.0',
      context: {
        appId: 'app_1',
        environment: 'development',
        tenantId: 'tenant-a',
        actor: { id: 'user-1', roles: [] },
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      },
      slotContext: { jobId },
    }),
  );
}

describe('Phase 2 resolutions', () => {
  it('resolves an installed panel like the runtime: ids substituted, members derived', async () => {
    runtime.panels = () => [INSTALLED];
    const response = await resolveSlot('job_7');
    expect(response.status).toBe(200);
    expect(response.headers.get('x-adaptive-response-signature')).toMatch(/^v1=[0-9a-f]{64}$/);
    const resolution = parseDocument(
      'slot-resolution',
      new Uint8Array(await response.arrayBuffer()),
    );
    expect(resolution.panels).toEqual([
      {
        feature: FEATURE,
        panelId: PANEL_ID,
        tree: TREE,
        data: {
          job: { resource: 'jobs.get', input: { jobId: 'job_7' } },
          inspection: { record: { collection: 'inspections', id: 'job_7' } },
        },
        collections: { inspections: INSPECTIONS },
        forms: {
          inspection: {
            saveRecord: { collection: 'inspections', id: 'job_7' },
            thenAction: 'jobs.recordInspection',
          },
        },
        actions: {
          'jobs.recordInspection': { version: '1.0.0' },
          'jobs.requestReview': { version: '1.0.0' },
        },
      },
    ]);
  });

  it('withholds a panel whose record id does not substitute to a record id', async () => {
    runtime.panels = () => [INSTALLED];
    const responses = await Promise.all(['job 7', null, 7].map((jobId) => resolveSlot(jobId)));
    const bodies = await Promise.all(responses.map((response) => response.json()));
    expect(bodies).toEqual(bodies.map(() => expect.objectContaining({ panels: [] })));
  });

  it('keeps a Phase 1 tree in the Phase 1 panel shape', async () => {
    runtime.panels = () => [
      {
        feature: 'hello',
        panelId: 'greeting',
        tree: { protocol: 1, data: {}, root: { type: 'text', value: 'Hello' } },
      },
    ];
    const response = await resolveSlot('job_1');
    const body = parseDocument('slot-resolution', new Uint8Array(await response.arrayBuffer()));
    expect(body).toMatchObject({
      panels: [
        {
          feature: 'hello',
          panelId: 'greeting',
          tree: { protocol: 1, data: {}, root: { type: 'text', value: 'Hello' } },
          data: {},
        },
      ],
    });
    expect(Object.keys(body.panels[0] ?? {}).toSorted()).toEqual([
      'data',
      'feature',
      'panelId',
      'tree',
    ]);
  });

  it('refuses to send a panel the real runtime could not (never MACed)', async () => {
    // A canonical panel that omits the forms and actions its tree uses.
    runtime.panels = () => [{ ...formPanel('job_1'), forms: undefined, actions: undefined }];
    const response = await resolveSlot('job_1');
    expect(response.status).not.toBe(200);
    expect(response.headers.get('x-adaptive-response-signature')).toBeNull();
  });
});

describe('packaging', () => {
  it('is a separate entry point: nothing test-only is reachable from the main one', async () => {
    const pkg: { exports: Record<string, Record<string, string>> } = JSON.parse(
      await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
    );
    expect(pkg.exports['./testing']?.['@adaptive/source']).toBe('./src/fake-runtime.ts');
    // Walk the main entry point's relative imports (`./` and `../`, resolved per file).
    const seen = new Set<string>();
    const visit = async (url: URL): Promise<void> => {
      if (seen.has(url.href)) return;
      seen.add(url.href);
      const source = await readFile(fileURLToPath(url), 'utf8');
      const imports = [...source.matchAll(/from '(\.\.?\/[^']+)'/g)].map((match) => match[1] ?? '');
      await Promise.all(imports.map((file) => visit(new URL(file, url))));
    };
    await visit(new URL('./index.ts', import.meta.url));
    expect(seen.size).toBeGreaterThan(5);
    for (const file of seen) expect(file).not.toMatch(/fake-runtime|testing|test-|conformance/);
    const sdk = await import('./index.ts');
    expect(Object.keys(sdk)).not.toContain('startFakeRuntime');
  });
});

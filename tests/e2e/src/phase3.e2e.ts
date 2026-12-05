import { randomBytes } from 'node:crypto';
// Phase 3 exit gate (docs/plans/phase3-plan.md, spec §14): install a signed version and the
// runtime acknowledges it; atomic activation, rollback, offline and expiry hold. Everything is
// real: management (Laravel Rust, SLH-DSA signing with the `keys:dev` keys, queue worker and
// scheduler), the build worker (one Docker container per build), the runtime in managed mode,
// the built reference app with the installation-index bypass configured, Postgres, S3 and
// Chromium. The one test-only piece is a pass-through proxy between the runtime and management
// (src/managed/proxy.ts), used to tamper with a snapshot in scenario h.
//
// The scenarios share one control plane and run in order: a installs v1.1.0, b swaps to a v1.2.0
// variant under load, c rolls back, d–g take pieces down, h tampers, e lets the lease run out.
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';

import type { JobBeforeCompleteInput } from '@eachform/protocol';
import { createEachformServer, protocolSchema } from '@eachform/server';
import type { GuardHook, TrustedContext } from '@eachform/server';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closeDb, getDb } from '../../../apps/reference-field-service/src/server/db/client.ts';
import { seed } from '../../../apps/reference-field-service/src/server/db/seed.ts';
import { setup as resetAppDatabase } from '../../../apps/reference-field-service/src/test/global-setup.ts';
import {
  addChecklist,
  addVerifiedPhotos,
  call,
  cloneJob,
  completeViaRest,
  JOBS,
  jobStatus,
  sessionCookie,
  slotRequest,
  storedRecords,
  TENANTS,
  USERS,
} from './harness.ts';
import { ControlPlaneProxy } from './managed/proxy.ts';
import {
  APP,
  ENVIRONMENT,
  MANAGEMENT_PASSWORD,
  MANAGEMENT_USERS,
  ManagedStack,
  ORG,
  recreateDatabase,
  REPO,
  SUITES,
  withDatabase,
} from './managed/stack.ts';
import { openJob, sidebar, signIn } from './pages.ts';

const FEATURE = 'installation-compliance';
const EXAMPLE = `${REPO}examples/features/${FEATURE}`;
const STATE = `${REPO}target/e2e-managed`;
const ENV_PATH = `/orgs/${ORG}/apps/${APP}/environments/${ENVIRONMENT}`;
const APP_ENV = ['--app', APP, '--env', ENVIRONMENT];
const GRANTS = [
  '--grant',
  'jobs.read',
  '--grant',
  'inspections.write',
  '--collection',
  'inspections',
];

/** What tells the two versions apart: the panel's title and the guard's photo message. */
const V1 = { title: 'Installation compliance', photos: '3 verified photos required, 0 provided' };
const V2 = {
  title: 'Installation compliance v2',
  photos: 'v2: 3 verified photos required, 0 provided',
};

const HIGH = JOBS.acmeCommercialHigh;
/** Tenant A jobs the scenarios add (clones of HIGH: commercial, tech1, no photos). */
const GUARDED = 'job_p3e_guarded'; // 7 500 $: the guard always denies (photos missing)
const RECORDS = 'job_p3e_records'; // checklist answers written under v1.2.0, read after rollback
// 3 000 $ with 3 verified photos and a checklist: the guard allows (no approval at or under $5,000).
const allowedJob = (n: number) => `job_p3e_allowed_${n}`;
const birchJob = (n: number) => `job_p3e_birch_${n}`; // tenant B: no feature installed

const timings: Record<string, number> = {};
let stack: ManagedStack;
let proxy: ControlPlaneProxy;
let browser: Browser;
let probe: GuardHook<JobBeforeCompleteInput>;
let publisher: Page;
let owner: Page;
let artifactV1 = '';
let artifactV2 = '';

// --- helpers -----------------------------------------------------------------------------------

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `check` until it returns a value (not undefined); generous "not hung" ceiling. */
async function eventually<T>(
  what: string,
  check: () => Promise<T | undefined>,
  timeoutMs = 240_000,
  intervalMs = 500,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- polling
      const value = await check();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    // oxlint-disable-next-line no-await-in-loop -- polling
    await sleep(intervalMs);
  }
  const why = last instanceof Error ? `: ${last.message}` : '';
  throw new Error(`timed out waiting for ${what}${why}`);
}

/** Records how long a scenario took (printed at the end). */
async function timed<T>(name: string, body: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await body();
  } finally {
    timings[name] = Math.round(performance.now() - started);
  }
}

/** A JSON object (narrowed from `unknown` without assertions). */
type JsonObject = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `value[key]` for a JSON object, else undefined. */
function prop(value: unknown, key: string): unknown {
  return isObject(value) ? value[key] : undefined;
}

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/** Which version a text belongs to, or undefined for anything else. */
function versionOf(value: string | null | undefined, v1: string, v2: string): 1 | 2 | undefined {
  if (value === v1) return 1;
  return value === v2 ? 2 : undefined;
}

/** Runs the `eachform` CLI as `as` and parses its `--json` output. */
async function eachform(as: 'engineer' | 'publisher', ...args: string[]): Promise<JsonObject> {
  const result = await stack.cli(as, args);
  if (result.code !== 0) {
    throw new Error(
      `eachform ${args.join(' ')} exited ${result.code}:\n${result.stderr}${result.stdout}`,
    );
  }
  const parsed: unknown = JSON.parse(result.stdout);
  if (!isObject(parsed)) throw new Error(`eachform ${args.join(' ')} printed ${result.stdout}`);
  return parsed;
}

interface Health {
  readonly mode: string | undefined;
  readonly state: string | undefined;
  readonly generation: number | undefined;
  readonly notAfter: string | undefined;
}

async function health(): Promise<Health> {
  const response = await fetch(`${stack.runtimeUrl}/v1/health`, {
    signal: AbortSignal.timeout(5000),
  });
  const body: unknown = await response.json();
  const generation = prop(body, 'generation');
  return {
    mode: asString(prop(body, 'mode')),
    state: asString(prop(body, 'state')),
    generation: typeof generation === 'number' ? generation : undefined,
    notAfter: asString(prop(body, 'notAfter')),
  };
}

/** Waits until the runtime serves `generation` (or higher), active. */
async function activeGeneration(atLeast: number): Promise<number> {
  return eventually(`runtime generation >= ${atLeast}`, async () => {
    const h = await health();
    return h.state === 'active' && (h.generation ?? 0) >= atLeast ? h.generation : undefined;
  });
}

const CONTEXT_A: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: USERS.acmeTech1.id, roles: ['technician'] },
};
const DENIED_INPUT: JobBeforeCompleteInput = {
  job: { id: 'job_probe', kind: 'commercial', valueCents: 750_000, status: 'in_progress' },
  evidence: { verifiedPhotoRefs: [], checklistComplete: false, supervisorApproval: null },
};

/** What the probe SDK logged (its warnings say why a decision was `unavailable`). */
const probeLog: string[] = [];

/** The runtime's decision for tenant A through the server SDK: generation and photo message. */
async function probeGuard(): Promise<{
  outcome: string;
  generation: number;
  message: string;
  traceId: string;
}> {
  const decision = await probe.evaluate(DENIED_INPUT, { context: CONTEXT_A });
  const message = asString(prop(decision.reasons[0], 'message')) ?? '';
  // No runtime decision at all (the SDK's own `unavailable`): generation -1.
  return {
    outcome: decision.outcome,
    generation: decision.generation ?? -1,
    message,
    traceId: decision.traceId,
  };
}

/** The runtime's own time for a guard decision, from its log (ANSI colours stripped), or null. */
function runtimeElapsedMs(traceId: string): number | null {
  const log = readFileSync(`${stack.logs}/runtime.log`, 'utf8')
    .split(String.fromCharCode(27))
    .map((part) => part.replace(/^\[[\d;]*m/, ''))
    .join('');
  const line = log.split('\n').find((l) => l.includes(`trace_id=${traceId}`));
  const elapsed = line === undefined ? undefined : /elapsed_ms=([\d.]+)/.exec(line)?.[1];
  return elapsed === undefined ? null : Number(elapsed);
}

/** The panel title of a slot answer (the first strong text of the tree), or null. */
function panelTitle(body: unknown): string | null {
  const panels = prop(body, 'panels');
  const tree = JSON.stringify(Array.isArray(panels) ? prop(panels[0], 'tree') : null) ?? '';
  return /"value":"(Installation compliance[^"]*)"/.exec(tree)?.[1] ?? null;
}

/** First reason message and code of a REST completion answer. */
function firstReason(body: unknown): { code: string | undefined; message: string | undefined } {
  const reasons = prop(body, 'reasons');
  const first: unknown = Array.isArray(reasons) ? reasons[0] : undefined;
  return { code: asString(prop(first, 'code')), message: asString(prop(first, 'message')) };
}

/** A management UI session (Chromium) for one of the seeded users. */
async function managementSession(email: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: stack.managementUrl });
  const page = await context.newPage();
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(MANAGEMENT_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/dashboard');
  return page;
}

interface RuntimeRow {
  readonly state: string;
  readonly activeDesired: string;
  readonly lastError: string;
  readonly killSwitch: string;
}

/** The runtime's row on the environment status page (what its last ack said). */
async function runtimeRow(page: Page): Promise<RuntimeRow> {
  await page.goto(ENV_PATH);
  const row = page
    .getByRole('row')
    .filter({ hasText: /rt-[0-9a-f]{32}/ })
    .first();
  await row.waitFor({ timeout: 30_000 });
  const cells = row.getByRole('cell');
  return {
    state: (await cells.nth(1).innerText()).trim(),
    activeDesired: (await cells.nth(2).innerText()).trim(),
    lastError: (await cells.nth(3).innerText()).trim(),
    killSwitch: (await cells.nth(4).innerText()).trim(),
  };
}

/** Waits until the environment page shows a runtime ack matching `ok`. */
function ackShown(
  what: string,
  ok: (row: RuntimeRow) => boolean,
  timeoutMs?: number,
): Promise<RuntimeRow> {
  return eventually(
    `management UI: ${what}`,
    async () => {
      const row = await runtimeRow(publisher);
      return ok(row) ? row : undefined;
    },
    timeoutMs,
    1000,
  );
}

/** A copy of the example feature as version 1.2.0 with a visible text change. */
function variantV2(): string {
  const dir = `${STATE}/feature-v2`;
  cpSync(EXAMPLE, dir, {
    recursive: true,
    filter: (source) => !/[/\\](dist|node_modules)([/\\]|$)/.test(source),
  });
  const edit = (path: string, from: string, to: string) => {
    const text = readFileSync(`${dir}/${path}`, 'utf8');
    if (!text.includes(from)) throw new Error(`${path} has no ${from}`);
    writeFileSync(`${dir}/${path}`, text.replace(from, to));
  };
  edit('feature.json', '"version": "1.1.0"', '"version": "1.2.0"');
  edit('ui/inspection-panel.json', `"value": "${V1.title}"`, `"value": "${V2.title}"`);
  edit(
    'hooks/before-complete.ts',
    'message: `${REQUIRED_PHOTOS} verified',
    'message: `v2: ${REQUIRED_PHOTOS} verified',
  );
  return dir;
}

/** Pushes, builds (real isolated build) and returns the succeeded build. */
async function pushAndBuild(dir: string): Promise<{ id: string; artifactDigest: string }> {
  const draft = await eachform('engineer', 'feature', 'push', dir, '--app', APP);
  const build = await eachform(
    'engineer',
    'build',
    'start',
    ...APP_ENV,
    '--feature',
    FEATURE,
    '--revision',
    String(draft['revision']),
    '--wait',
  );
  expect(build).toMatchObject({
    state: 'succeeded',
    artifactDigest: expect.stringMatching(/^sha256:/),
  });
  return { id: String(build['id']), artifactDigest: String(build['artifactDigest']) };
}

/** Ticks the three checklist items in the job sidebar and saves. */
async function saveChecklist(page: Page): Promise<void> {
  const panel = sidebar(page);
  for (const item of ['Panels and rails secured', 'Wiring checked', 'Labels applied']) {
    // oxlint-disable-next-line no-await-in-loop -- one control after another, like a user
    await panel.getByLabel(item).check();
  }
  const answer = page.waitForResponse((r) => r.url().endsWith('/api/eachform/submit'));
  await panel.getByRole('button', { name: 'Save inspection' }).click();
  expect((await answer).status()).toBe(200);
  await panel.getByRole('status').filter({ hasText: 'Saved.' }).waitFor();
}

const complete = (jobId: string, token: string = USERS.acmeTech1.apiToken) =>
  completeViaRest(jobId, token, stack.appUrl);

// --- the stack ---------------------------------------------------------------------------------

beforeAll(async () => {
  const adminUrl = process.env['E2E_CONTROL_ADMIN_URL'];
  const appDatabaseUrl = process.env['DATABASE_URL'];
  if (!adminUrl || !appDatabaseUrl) {
    throw new Error(
      'E2E_CONTROL_ADMIN_URL and DATABASE_URL are not set: run `mise run e2e:managed`',
    );
  }
  rmSync(STATE, { recursive: true, force: true });
  await resetAppDatabase();
  await seed(getDb());
  await recreateDatabase(adminUrl, 'eachform_control_e2e');

  const [management, runtime, app] = await Promise.all([freePort(), freePort(), freePort()]);
  proxy = new ControlPlaneProxy(`http://127.0.0.1:${management}`);
  const key = { id: 'p3e-1', secret: randomBytes(32).toString('hex') };
  stack = new ManagedStack({
    dir: STATE,
    controlDatabaseUrl: withDatabase(adminUrl, 'eachform_control_e2e'),
    appDatabaseUrl,
    ports: { management: management ?? 0, runtime: runtime ?? 0, app: app ?? 0 },
    runtimeControlPlane: await proxy.start(),
    runtimeKey: key,
    pollIntervalSeconds: 1,
    leaseSeconds: 86_400,
    echo: process.env['E2E_VERBOSE'] === '1',
  });
  await timed('stack start', async () => {
    await stack.prepare();
    await stack.startAll();
  });

  // A server SDK of our own against the same runtime: decisions carry their generation.
  const sdk = createEachformServer({
    appId: APP,
    environment: ENVIRONMENT,
    runtime: { url: stack.runtimeUrl, keyId: key.id, secret: key.secret },
    logger: {
      warn: (event, fields) => probeLog.push(`warn ${event} ${JSON.stringify(fields)}`),
      error: (event, fields) => probeLog.push(`error ${event} ${JSON.stringify(fields)}`),
    },
  });
  probe = sdk.hook('job.beforeComplete', {
    version: '1.0.0',
    description: 'The reference completion guard (exit-gate probe).',
    input: protocolSchema('job.beforeComplete@1.0.0.input'),
    mode: 'guard',
    failurePolicy: 'deny',
    deadlineMs: 100, // the SDK maximum, as in the reference app
  });

  await cloneJob(HIGH.id, GUARDED, 750_000);
  await cloneJob(HIGH.id, RECORDS, 750_000);
  for (let n = 1; n <= 6; n += 1) {
    // oxlint-disable-next-line no-await-in-loop -- a handful of rows
    await cloneJob(HIGH.id, allowedJob(n), 300_000);
    // oxlint-disable-next-line no-await-in-loop -- a handful of rows
    await addVerifiedPhotos(allowedJob(n), TENANTS.acme.id, 3, USERS.acmeSupervisor.id);
    // oxlint-disable-next-line no-await-in-loop -- a handful of rows
    await addChecklist(allowedJob(n), TENANTS.acme.id, USERS.acmeTech1.id);
    // oxlint-disable-next-line no-await-in-loop -- a handful of rows
    await cloneJob(JOBS.birchCommercialHigh.id, birchJob(n), 750_000);
  }

  browser = await chromium.launch();
  publisher = await managementSession(MANAGEMENT_USERS.publisher);
  owner = await managementSession(MANAGEMENT_USERS.owner);
});

afterAll(async () => {
  await browser?.close();
  await stack?.stopAll();
  await proxy?.close();
  await closeDb();
  process.stdout.write(`\nPhase 3 e2e timings (ms): ${JSON.stringify(timings)}\n`);
});

// --- the exit gate -----------------------------------------------------------------------------

describe('Phase 3 exit gate: managed mode', () => {
  it('a: install a signed version: CLI push and build, approval in the UI, install, runtime ack, panel and guard', async () => {
    await timed('a install', async () => {
      // Before anything is published the runtime knows nothing, so every guard fails closed.
      expect(await health()).toMatchObject({ mode: 'managed', state: 'unknown' });

      const contract = `${REPO}apps/reference-field-service/eachform/contracts/fieldservice.contract.json`;
      const registered = await eachform('engineer', 'contracts', 'push', contract, ...APP_ENV);
      await eachform(
        'publisher',
        'contracts',
        'activate',
        String(registered['digest']),
        ...APP_ENV,
      );
      const contractOnly = await activeGeneration(1);

      // The provider's own behavioural suite for the guard (ADR-0026): the build runs it on the
      // artifact, and approval needs it to pass.
      await eachform(
        'publisher',
        'suite',
        'push',
        SUITES[5000],
        '--app',
        APP,
        '--feature',
        FEATURE,
      );
      const build = await timed('a build', () => pushAndBuild(EXAMPLE));
      artifactV1 = build.artifactDigest;

      // The publisher approves in the management UI; the dialog shows the exact digest it signs.
      await publisher.goto(`/orgs/${ORG}/apps/${APP}/builds/${build.id}`);
      await publisher.getByRole('button', { name: 'Approve', exact: true }).click();
      const dialog = publisher.getByRole('dialog');
      const digest = dialog.getByTestId('approval-digest');
      await digest.filter({ hasText: artifactV1 }).waitFor();
      expect(await digest.innerText()).toBe(artifactV1);
      await dialog.getByRole('button', { name: 'Approve this digest' }).click();
      await publisher.getByText(/^approved /).waitFor();

      const installed = await eachform(
        'publisher',
        'install',
        'tenant-a',
        FEATURE,
        ...APP_ENV,
        '--artifact',
        artifactV1,
        ...GRANTS,
      );
      expect(installed).toMatchObject({
        tenant: 'tenant-a',
        feature: FEATURE,
        artifact: artifactV1,
        version: '1.1.0',
        state: 'enabled',
      });

      // The runtime pulls, verifies and activates the new generation, then acknowledges it.
      const generation = await activeGeneration(contractOnly + 1);
      const row = await ackShown(`runtime acknowledged generation ${generation}`, (r) =>
        r.activeDesired.startsWith(`${generation} / ${generation}`),
      );
      expect(row).toMatchObject({ state: 'active', lastError: '—' });
      expect(row.activeDesired).toContain('current');
      // Installations: desired == acknowledged for tenant A.
      const cell = await eventually('installation acknowledged', async () => {
        await publisher.goto(`${ENV_PATH}/installations`);
        const tenantRow = publisher.getByRole('row').filter({ hasText: 'tenant-a' });
        const text = await tenantRow.innerText();
        return text.includes(`Runtimes run generation ${generation}`) && /\bLive\b/.test(text)
          ? text
          : undefined;
      });
      expect(cell).toContain('1.1.0');
      expect(
        await publisher.getByText(`Runtimes should run generation ${generation}.`).count(),
      ).toBe(1);

      // The reference app: the panel for tenant A, the guard on completion.
      const { page } = await signIn(browser, USERS.acmeTech1.email, stack.appUrl);
      await openJob(page, HIGH.id);
      await sidebar(page).getByText(V1.title, { exact: true }).waitFor();
      const supervisor = { token: USERS.acmeSupervisor.apiToken, base: stack.appUrl };
      const photo = await call(
        'POST',
        `/api/jobs/${HIGH.id}/photos/pho_acme_high_3/verify`,
        supervisor,
      );
      expect(photo.status).toBe(200);
      expect((await call('POST', `/api/jobs/${HIGH.id}/approval`, supervisor)).status).toBe(200);
      // Photos and approval are there; without the inspection the guard still denies.
      const denied = await complete(HIGH.id);
      expect(denied.status).toBe(422);
      expect(firstReason(denied.body).code).toBe('compliance.checklist_incomplete');
      await saveChecklist(page);
      expect((await complete(HIGH.id)).status).toBe(200);
      expect(await jobStatus(HIGH.id)).toBe('completed');

      // Tenant B is unaffected: no panel, and its commercial job completes without evidence.
      const birch = await slotRequest(
        await sessionCookie(USERS.birchTech1.email),
        {
          slot: 'job.details.sidebar',
          slotContext: { jobId: JOBS.birchCommercialHigh.id },
        },
        { base: stack.appUrl },
      );
      expect(birch).toMatchObject({ status: 200, body: { panels: [] } });
      expect((await complete(JOBS.birchCommercialHigh.id, USERS.birchTech1.apiToken)).status).toBe(
        200,
      );
      await page.context().close();
    });
  });

  it('b: atomic activation: a new version under continuous guarded requests, no mix, no failures', async () => {
    await timed('b atomic', async () => {
      const build = await timed('b build', () => pushAndBuild(variantV2()));
      artifactV2 = build.artifactDigest;
      expect(artifactV2).not.toBe(artifactV1);
      await eachform(
        'publisher',
        'release',
        'approve',
        build.id,
        '--digest',
        artifactV2,
        '--trust-root',
        `${REPO}target/dev-keys/trust-root.json`,
      );
      const before = (await health()).generation ?? 0;

      type Seen =
        | { version: 1 | 2; generation?: number }
        | { failure: string }
        | { localTimeout: string };
      const traffic = { stop: false };
      const cookie = await sessionCookie(USERS.acmeTech1.email);
      const loop = async (step: () => Promise<Seen>): Promise<Seen[]> => {
        const seen: Seen[] = [];
        while (!traffic.stop) {
          // oxlint-disable-next-line no-await-in-loop -- one request after another per client
          seen.push(await step().catch((error: unknown) => ({ failure: String(error) })));
          // oxlint-disable-next-line no-await-in-loop -- pacing
          await sleep(5);
        }
        return seen;
      };
      const sdkStep = async (): Promise<Seen> => {
        const d = await probeGuard();
        const v = versionOf(d.message, V1.photos, V2.photos);
        if (d.outcome === 'denied' && v !== undefined)
          return { version: v, generation: d.generation };
        const log = probeLog.findLast((l) => l.includes(d.traceId));
        // The SDK's deadline is wall time in this process, which runs five more clients: a reply
        // parsed too late is the probe's own `unavailable` (fail closed), checked below.
        return log?.includes('"kind":"timeout"') === true && d.generation === -1
          ? { localTimeout: d.traceId }
          : { failure: `sdk: ${JSON.stringify(d)}; SDK log: ${log ?? 'none'}` };
      };
      const restStep = async (): Promise<Seen> => {
        const r = await complete(GUARDED);
        const v = versionOf(firstReason(r.body).message, V1.photos, V2.photos);
        return r.status === 422 && v !== undefined
          ? { version: v }
          : { failure: `rest: ${r.status} ${r.text}` };
      };
      const slotStep = async (): Promise<Seen> => {
        const r = await slotRequest(
          cookie,
          { slot: 'job.details.sidebar', slotContext: { jobId: GUARDED } },
          { base: stack.appUrl },
        );
        const v = versionOf(panelTitle(r.body), V1.title, V2.title);
        return r.status === 200 && v !== undefined
          ? { version: v }
          : { failure: `slot: ${r.status} ${r.text}` };
      };
      // Two sequential clients of each kind: the server SDK straight to the runtime (decisions
      // carry their generation), the app's REST completion and the app's slot route.
      const running = {
        sdk: Promise.all([loop(sdkStep), loop(sdkStep)]),
        rest: Promise.all([loop(restStep), loop(restStep)]),
        slot: Promise.all([loop(slotStep), loop(slotStep)]),
      };
      await sleep(1500); // v1 traffic first

      await eachform(
        'publisher',
        'install',
        'tenant-a',
        FEATURE,
        ...APP_ENV,
        '--artifact',
        artifactV2,
        ...GRANTS,
      );
      const after = await activeGeneration(before + 1);
      await sleep(1500); // v2 traffic after
      traffic.stop = true;
      const results = {
        sdk: await running.sdk,
        rest: await running.rest,
        slot: await running.slot,
      };

      const all = [...results.sdk, ...results.rest, ...results.slot].flat();
      expect(all.filter((s) => 'failure' in s)).toEqual([]);
      // A probe timeout counts only if the runtime itself was slow: it must have logged the
      // decision well within the 100 ms deadline. And they stay rare (under 1 % of the probes).
      const localTimeouts = all.flatMap((s) => ('localTimeout' in s ? [s.localTimeout] : []));
      const slowInRuntime = localTimeouts
        .map((traceId) => ({ traceId, runtimeMs: runtimeElapsedMs(traceId) }))
        .filter(({ runtimeMs }) => runtimeMs === null || runtimeMs >= 50);
      expect(slowInRuntime).toEqual([]);
      expect(localTimeouts.length).toBeLessThan(results.sdk.flat().length / 100);
      // Each client saw v1, then v2, and never v1 again: one swap, no interleaving.
      const sequences = Object.entries(results).flatMap(([kind, runs]) =>
        runs.map((seen) => {
          const versions = seen.flatMap((s) => ('version' in s ? [s.version] : []));
          const firstV2 = versions.indexOf(2);
          return {
            kind,
            first: versions[0],
            last: versions.at(-1),
            v1AfterV2: firstV2 >= 0 && versions.slice(firstV2).some((v) => v !== 2),
          };
        }),
      );
      expect(sequences).toEqual(
        sequences.map(({ kind }) => ({ kind, first: 1, last: 2, v1AfterV2: false })),
      );
      // Every decision's content matches its generation: v1 code at `before`, v2 code at `after`.
      const mismatched = results.sdk
        .flat()
        .filter((s) => 'version' in s && s.generation !== (s.version === 1 ? before : after));
      expect(mismatched).toEqual([]);
      process.stdout.write(
        `atomic activation ${before} -> ${after}: ${all.length} requests (sdk ${results.sdk.flat().length}, rest ${results.rest.flat().length}, slot ${results.slot.flat().length}), 0 failed, ${localTimeouts.length} probe timeouts in the test process\n`,
      );

      // A technician saves the checklist under v1.2.0 (for the rollback scenario).
      const { page } = await signIn(browser, USERS.acmeTech1.email, stack.appUrl);
      await openJob(page, RECORDS);
      await sidebar(page).getByText(V2.title, { exact: true }).waitFor();
      await saveChecklist(page);
      await page.context().close();
    });
  });

  it('c: rollback publishes a higher generation with the earlier artifact; the text reverts and records survive', async () => {
    await timed('c rollback', async () => {
      const before = (await probeGuard()).generation;
      const rolledBack = await eachform(
        'publisher',
        'rollback',
        'tenant-a',
        FEATURE,
        ...APP_ENV,
        '--reason',
        'p3e: back to 1.1.0',
      );
      expect(rolledBack).toMatchObject({
        artifact: artifactV1,
        version: '1.1.0',
        previousArtifact: artifactV2,
      });
      const generation = await activeGeneration(before + 1);
      expect(generation).toBeGreaterThan(before);
      // The higher generation runs the earlier artifact's code.
      expect(await probeGuard()).toMatchObject({
        outcome: 'denied',
        generation,
        message: V1.photos,
      });

      const { page } = await signIn(browser, USERS.acmeTech1.email, stack.appUrl);
      await openJob(page, RECORDS);
      const panel = sidebar(page);
      await panel.getByText(V1.title, { exact: true }).waitFor();
      expect(await panel.getByText(V2.title).count()).toBe(0);
      // The answers saved under 1.2.0 are still there: feature data is not rolled back.
      for (const item of ['Panels and rails secured', 'Wiring checked', 'Labels applied']) {
        // oxlint-disable-next-line no-await-in-loop -- three checkboxes
        expect(await panel.getByLabel(item).isChecked()).toBe(true);
      }
      expect(await storedRecords()).toEqual(
        expect.arrayContaining([
          {
            tenant: 'tenant-a',
            feature: FEATURE,
            collection: 'inspections',
            id: RECORDS,
            version: 1,
          },
          {
            tenant: 'tenant-a',
            feature: FEATURE,
            collection: 'inspections',
            id: HIGH.id,
            version: 1,
          },
        ]),
      );
      await page.context().close();

      const row = await ackShown(`rollback generation ${generation} acknowledged`, (r) =>
        r.activeDesired.startsWith(`${generation} / ${generation}`),
      );
      expect(row.state).toBe('active');
    });
  });

  it('d: management outage within the lease: guards and panels keep working, also across a runtime restart', async () => {
    await timed('d offline', async () => {
      const generation = (await health()).generation;
      await stack.stopManagement();
      const offline = async (allowed: string) => {
        expect(await health()).toMatchObject({ state: 'active', generation });
        const denied = await complete(GUARDED);
        expect(denied.status).toBe(422);
        expect(firstReason(denied.body).message).toBe(V1.photos);
        expect((await complete(allowed)).status).toBe(200);
        const { page } = await signIn(browser, USERS.acmeTech1.email, stack.appUrl);
        await openJob(page, GUARDED);
        await sidebar(page).getByText(V1.title, { exact: true }).waitFor();
        await page.context().close();
      };
      await offline(allowedJob(1));

      // Restart the runtime while management is down: it restores and re-verifies its cache.
      await stack.stopRuntime();
      await stack.startRuntime();
      await activeGeneration(generation ?? 0);
      await offline(allowedJob(2));
    });
  });

  it('f: the local kill switch works offline and the ack reports it once management is back', async () => {
    await timed('f kill switch', async () => {
      stack.writePolicy({
        protocol: 1,
        deny: [{ feature: FEATURE, tenant: 'tenant-a', reason: 'p3e incident 42' }],
      });
      // The runtime re-reads the file within 2 s (watched through the SDK, without side effects).
      await eventually(
        'kill switch deny',
        async () => ((await probeGuard()).message === 'p3e incident 42' ? true : undefined),
        60_000,
      );
      // A job the guard would allow is now denied by the kill switch.
      const denied = await complete(allowedJob(3));
      expect(denied.status).toBe(422);
      expect(await jobStatus(allowedJob(3))).toBe('in_progress');
      expect(firstReason(denied.body)).toMatchObject({
        code: 'kill_switch',
        message: 'p3e incident 42',
      });
      // Tenant B is not affected.
      expect((await complete(birchJob(1), USERS.birchTech1.apiToken)).status).toBe(200);

      await stack.startManagement();
      const row = await ackShown('kill switch with 1 entry', (r) =>
        r.killSwitch.startsWith('1 entry'),
      );
      expect(row.state).toBe('active');

      stack.writePolicy();
      await eventually(
        'kill switch lifted',
        async () => ((await probeGuard()).message === V1.photos ? true : undefined),
        60_000,
      );
      expect((await complete(allowedJob(3))).status).toBe(200);
      await ackShown('kill switch with 0 entries', (r) => r.killSwitch.startsWith('0 entries'));
    });
  });

  it('g: runtime outage: the signed index lets tenant B complete; tenant A fails closed', async () => {
    await timed('g index bypass', async () => {
      // Make sure the app has seen the current generation (it refreshes its index on a newer one).
      expect((await complete(GUARDED)).status).toBe(422);
      await sleep(2000);
      await stack.stopRuntime();

      expect((await complete(birchJob(2), USERS.birchTech1.apiToken)).status).toBe(200);
      expect(await jobStatus(birchJob(2))).toBe('completed');
      const a = await complete(allowedJob(4));
      expect(a).toMatchObject({ status: 503, body: { error: 'completion_unavailable' } });
      expect(await jobStatus(allowedJob(4))).toBe('in_progress');
      const slot = await slotRequest(
        await sessionCookie(USERS.acmeTech1.email),
        {
          slot: 'job.details.sidebar',
          slotContext: { jobId: GUARDED },
        },
        { base: stack.appUrl },
      );
      expect(slot.status).toBe(503);

      await stack.startRuntime();
      await activeGeneration(1);
      expect((await complete(allowedJob(4))).status).toBe(200);
    });
  });

  it('h: a tampered snapshot (forged lease extension) is refused; last-known-good stays; the ack and UI show it', async () => {
    await timed('h tamper', async () => {
      const good = await probeGuard();
      proxy.mode = 'extend-lease';
      await eachform(
        'publisher',
        'install',
        'tenant-a',
        FEATURE,
        ...APP_ENV,
        '--artifact',
        artifactV2,
        ...GRANTS,
      );
      // The forged payload no longer has the digest the signed index names: refused before any
      // of it is used (the signature covers the index, the index binds the snapshot's digest).
      const row = await ackShown('tamper refusal', (r) =>
        r.lastError.startsWith('invalid_envelope'),
      );
      expect(row.lastError).toContain("the index does not name the snapshot's object digest");
      expect(proxy.tampered).toBeGreaterThan(0);
      expect(row.state).toBe('error');
      expect(row.activeDesired.startsWith(`${good.generation} / `)).toBe(true);
      expect(row.activeDesired).toContain('behind');
      // Still serving the last-known-good generation (v1.1.0).
      expect(await health()).toMatchObject({ state: 'active', generation: good.generation });
      expect(await probeGuard()).toMatchObject({ generation: good.generation, message: V1.photos });

      proxy.mode = 'pass';
      const generation = await activeGeneration(good.generation + 1);
      expect(await probeGuard()).toMatchObject({ generation, message: V2.photos });
      const healed = await ackShown('recovered', (r) =>
        r.activeDesired.startsWith(`${generation} / ${generation}`),
      );
      expect(healed).toMatchObject({ state: 'active', lastError: '—' });
    });
  });

  it('e: expiry: past notAfter with management down, required guards fail closed; a reissue recovers', async () => {
    await timed('e expiry', async () => {
      // The owner shortens the lease to the test-environment minimum in the UI.
      await owner.goto(ENV_PATH);
      await owner.getByLabel('Lease in seconds').fill('60');
      await owner
        .locator('form')
        .filter({ has: owner.getByLabel('Lease in seconds') })
        .getByRole('button', { name: 'Save' })
        .click();
      await owner.getByText('(60 s)').waitFor();

      // The next generation carries the short lease.
      const before = (await health()).generation ?? 0;
      await eachform(
        'publisher',
        'rollback',
        'tenant-a',
        FEATURE,
        ...APP_ENV,
        '--reason',
        'p3e: short lease',
      );
      const generation = await activeGeneration(before + 1);
      await stack.stopManagement();
      const { notAfter } = await health();
      const leaseEnd = Date.parse(notAfter ?? '');
      expect(leaseEnd - Date.now()).toBeLessThanOrEqual(60_000);

      // Past notAfter: expired, fail closed for every tenant, no panels.
      const expired = await eventually(
        'runtime expired',
        async () => {
          const h = await health();
          return h.state === 'expired' ? h : undefined;
        },
        180_000,
        1000,
      );
      expect(expired.generation).toBe(generation);
      expect(Date.now()).toBeGreaterThanOrEqual(leaseEnd);
      expect(await probeGuard()).toMatchObject({ outcome: 'unavailable', generation });
      const a = await complete(allowedJob(5));
      expect(a).toMatchObject({ status: 503, body: { error: 'completion_unavailable' } });
      const b = await complete(birchJob(3), USERS.birchTech1.apiToken);
      expect(b).toMatchObject({ status: 503, body: { error: 'completion_unavailable' } });
      const slot = await slotRequest(
        await sessionCookie(USERS.acmeTech1.email),
        {
          slot: 'job.details.sidebar',
          slotContext: { jobId: GUARDED },
        },
        { base: stack.appUrl },
      );
      expect(slot).toMatchObject({ status: 200, body: { panels: [] } });
      // What the technician sees: no panel, and completion explains it with a reference.
      const { page } = await signIn(browser, USERS.acmeTech1.email, stack.appUrl);
      await openJob(page, allowedJob(5));
      await page.getByRole('button', { name: 'Complete job' }).click();
      const alert = page.getByRole('alert').filter({ hasText: /reference [0-9a-f]{32}/ });
      await alert.waitFor();
      expect(await sidebar(page).getByText(V1.title).count()).toBe(0);
      process.stdout.write(`expiry diagnostics in the app: ${await alert.innerText()}\n`);
      await page.context().close();

      // Management's web is back but nothing reissues yet: the runtime reports `expired`.
      await stack.startWeb();
      const row = await ackShown('runtime expired', (r) => r.state === 'expired');
      expect(row.activeDesired.startsWith(`${generation} / ${generation}`)).toBe(true);

      // The scheduler reissues the unchanged content as a new generation: recovery.
      stack.startWorkers();
      const reissued = await activeGeneration(generation + 1);
      expect(await probeGuard()).toMatchObject({
        outcome: 'denied',
        generation: reissued,
        message: V1.photos,
      });
      expect((await complete(allowedJob(5))).status).toBe(200);
      expect((await complete(birchJob(3), USERS.birchTech1.apiToken)).status).toBe(200);
      await ackShown('runtime active again', (r) => r.state === 'active');
    });
  });
});

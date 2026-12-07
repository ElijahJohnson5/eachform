// The commands that resolve their targets from the control plane (E7-d) against an in-test fake
// of the management API: the `link` picker and its flags, `status` and `templates offer` from the
// build list, rollback bound to the artifact shown (If-Match), the dev tenant mapping of
// `eachform dev`, and doctor's dev-tenant check.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { run } from './cli.ts';
import type { CliIo } from './cli.ts';
import { mapDevTenant } from './dev-tenant.ts';
import { devTenantFinding, unreachableFindings } from './doctor.ts';
import { ManagementClient } from './http.ts';

const TOKEN = 'efm_u_' + 'T'.repeat(44);
const BUILD_ID = '0193a5b0-7e1c-7cc2-8b1a-6f0e5d4c3b2a';
const ENV_ID = '0193a5b0-7e1c-7cc2-8b1a-6f0e5d4c3b2b';
const DIGEST = `sha256:${'a'.repeat(64)}`;

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly body: string;
  readonly headers: IncomingHttpHeaders;
}
const requests: Recorded[] = [];
const routes = new Map<string, { status: number; body?: unknown }[]>();
let server: Server;
let apiUrl: string;

/** Answers `method path` with `answers` in turn (the last one repeats). */
function route(key: string, ...answers: { status: number; body?: unknown }[]): void {
  routes.set(key, answers);
}

beforeAll(async () => {
  server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      const recorded = {
        method: incoming.method ?? '',
        path: (incoming.url ?? '').replace(/^\/api\/v1/u, ''),
        body: Buffer.concat(chunks).toString('utf8'),
        headers: incoming.headers,
      };
      requests.push(recorded);
      const queue = routes.get(`${recorded.method} ${recorded.path}`);
      const answer = (queue && queue.length > 1 ? queue.shift() : queue?.[0]) ?? {
        status: 404,
        body: { message: 'Not Found' },
      };
      const bytes = answer.body === undefined ? '' : JSON.stringify(answer.body);
      response.writeHead(answer.status, bytes ? { 'content-type': 'application/json' } : {});
      response.end(bytes);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  apiUrl = `http://127.0.0.1:${address.port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

let home: string;
let app: string;
beforeEach(() => {
  requests.length = 0;
  routes.clear();
  home = mkdtempSync(join(tmpdir(), 'e7d-cli-'));
  app = join(home, 'shop');
  mkdirSync(app, { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

interface Result {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly asked: readonly string[];
}

async function cli(
  argv: readonly string[],
  options: { answers?: string[]; confirm?: boolean } = {},
): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const answers = [...(options.answers ?? [])];
  const io: CliIo = {
    env: { XDG_CONFIG_HOME: join(home, 'config'), EACHFORM_API_URL: apiUrl, EACHFORM_TOKEN: TOKEN },
    home,
    cwd: app,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    sleep: async () => {},
    now: () => 1_800_000_000_000,
    readStdin: async () => '',
    ...(options.answers === undefined
      ? {}
      : {
          prompt: async (question: string) => {
            asked.push(question);
            return answers.shift() ?? '';
          },
        }),
    ...(options.confirm === undefined ? {} : { confirm: async () => options.confirm === true }),
  };
  const code = await run(argv, io);
  return { code, stdout: out.join('\n'), stderr: err.join('\n'), asked };
}

const environment = (name: string, isTest = true) => ({
  id: ENV_ID,
  name,
  isTest,
  leaseSeconds: 600,
});
const directory = (canCreate: boolean) => ({
  organization: { slug: 'acme', name: 'Acme' },
  role: canCreate ? 'owner' : 'engineer',
  canCreate,
  apps: [
    { slug: 'billing', name: 'Billing', environments: [environment('production', false)] },
    {
      slug: 'shop',
      name: 'Shop',
      environments: [environment('development'), environment('staging')],
    },
  ],
});
const linked = (): unknown => JSON.parse(readFileSync(join(app, 'eachform.json'), 'utf8'));

describe('link', () => {
  it('lists the apps and environments on a terminal and links the ones picked', async () => {
    route('GET /apps', { status: 200, body: directory(true) });
    const result = await cli(['link'], { answers: ['2', ''] });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(`Apps in acme on ${apiUrl} (you are owner):`);
    expect(result.stderr).toContain('  1) billing                  production');
    expect(result.stderr).toContain('  2) shop                     development, staging');
    expect(result.stderr).toContain('  3) create a new app');
    expect(result.stderr).toContain('Environments of shop:');
    expect(result.stderr).toContain('  1) development  (test)');
    expect(result.asked).toEqual(['Choose 1-3: ', 'Choose 1-3 [1]: ']);
    expect(result.stdout).toContain('to shop/development on');
    expect(linked()).toMatchObject({ app: 'shop', environment: 'development', apiUrl });
    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual(['GET /apps']);
  });

  it('asks again for an answer that is not on the list, and offers no create to non-owners', async () => {
    route('GET /apps', { status: 200, body: directory(false) });
    const result = await cli(['link'], { answers: ['9', '1', ''] });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('"9" is not on the list');
    expect(result.stderr).not.toContain('create a new');
    expect(linked()).toMatchObject({ app: 'billing', environment: 'production' });
  });

  it('creates an app and a test environment from the menu (owners)', async () => {
    route('GET /apps', { status: 200, body: directory(true) });
    route('POST /apps', {
      status: 201,
      body: { slug: 'mobile', name: 'mobile', environments: [] },
    });
    route('POST /apps/mobile/environments', { status: 201, body: environment('development') });
    const result = await cli(['link'], { answers: ['3', 'mobile', '1', ''] });
    expect(result.code).toBe(0);
    const posts = requests.filter((request) => request.method === 'POST');
    expect(posts.map((request) => [request.path, JSON.parse(request.body)])).toEqual([
      ['/apps', { slug: 'mobile', name: 'mobile' }],
      ['/apps/mobile/environments', { name: 'development', isTest: true }],
    ]);
    expect(linked()).toMatchObject({ app: 'mobile', environment: 'development' });
  });

  it('without a terminal needs --app and names the apps there are (EF0161)', async () => {
    route('GET /apps', { status: 200, body: directory(false) });
    const result = await cli(['link']);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^error\[EF0161\]: --app is required without a terminal/u);
    expect(result.stderr).toContain('acme has: billing (production); shop (development, staging)');
  });

  it('takes --app/--env, and names what exists for an unknown one (EF0163)', async () => {
    route('GET /apps', { status: 200, body: directory(false) });
    const ok = await cli(['link', '--app', 'shop', '--env', 'staging']);
    expect(ok.code).toBe(0);
    expect(linked()).toMatchObject({ app: 'shop', environment: 'staging' });
    const unknown = await cli(['link', '--app', 'shop', '--env', 'qa']);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toMatch(/^error\[EF0163\]: .*has no environment qa/u);
    expect(unknown.stderr).toContain('Pick one of: development, staging');
  });

  it('creates what --app/--env name with --create', async () => {
    route('GET /apps', { status: 200, body: directory(true) });
    route('POST /apps', {
      status: 201,
      body: { slug: 'mobile', name: 'mobile', environments: [] },
    });
    route('POST /apps/mobile/environments', { status: 201, body: environment('qa') });
    const result = await cli(['link', '--app', 'mobile', '--env', 'qa', '--create']);
    expect(result.code).toBe(0);
    expect(linked()).toMatchObject({ app: 'mobile', environment: 'qa' });
  });
});

function linkTo(target: { app: string; environment: string; tenant?: string }): void {
  writeFileSync(
    join(app, 'eachform.json'),
    JSON.stringify({
      app: target.app,
      environment: target.environment,
      ...(target.tenant === undefined ? {} : { dev: { tenant: target.tenant } }),
    }),
  );
}

const builds = '/apps/shop/environments/development/builds';
const build = {
  id: BUILD_ID,
  feature: 'loyalty',
  revision: 3,
  state: 'succeeded',
  attempts: 1,
  artifactDigest: DIGEST,
  version: '1.2.0',
  createdAt: '2026-12-01T10:00:00Z',
  finishedAt: '2026-12-01T10:01:00Z',
};

describe('builds from the control plane', () => {
  beforeEach(() => linkTo({ app: 'shop', environment: 'development' }));

  it('status <feature> shows the latest build of the environment', async () => {
    route('GET /apps/shop/environments/development/installations', {
      status: 200,
      body: { installations: [] },
    });
    route(`GET ${builds}?feature=loyalty&limit=1`, { status: 200, body: { data: [build] } });
    const result = await cli(['status', 'loyalty']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`  latest build: ${BUILD_ID} succeeded 1.2.0 ${DIGEST}`);
  });

  it('templates offer picks the latest succeeded build, or says there is none (EF0605)', async () => {
    route(`GET ${builds}?feature=loyalty&status=succeeded&limit=1`, {
      status: 200,
      body: { data: [] },
    });
    const none = await cli(['templates', 'offer', 'loyalty']);
    expect(none.code).toBe(1);
    expect(none.stderr).toMatch(/^error\[EF0605\]: loyalty has no succeeded build/u);
    route(`GET ${builds}?feature=loyalty&status=succeeded&limit=1`, {
      status: 200,
      body: { data: [build] },
    });
    route(`GET /builds/${BUILD_ID}`, {
      status: 200,
      body: { id: BUILD_ID, state: 'running', attempts: 1 },
    });
    const running = await cli(['templates', 'offer', 'loyalty']);
    expect(running.stderr).toContain(`build ${BUILD_ID} is running`);
    expect(requests.map((request) => request.path)).toContain(`/builds/${BUILD_ID}`);
  });
});

describe('rollback bound to what was shown', () => {
  const installations = '/apps/shop/environments/development/installations';
  const state: Record<string, unknown> = JSON.parse(
    readFileSync(
      new URL('../../../protocol/fixtures/valid/installation-state/observed.json', import.meta.url),
      'utf8',
    ),
  );
  const shown = String(state['artifact']);
  const path = `${installations}/tenant-a/installation-compliance/disable`;
  beforeEach(() => {
    linkTo({ app: 'shop', environment: 'development' });
    route(`GET ${installations}`, { status: 200, body: { installations: [state] } });
  });

  it('sends If-Match with the artifact it showed', async () => {
    route(`POST ${path}`, { status: 200, body: state });
    const result = await cli(['disable', 'installation-compliance', '--reason', 'r', '--yes']);
    expect(result.code).toBe(0);
    const post = requests.find((request) => request.method === 'POST');
    expect(post?.headers['if-match']).toBe(`"${shown}"`);
  });

  it('stops with EF0606 when the installation moved in between', async () => {
    route(`POST ${path}`, {
      status: 412,
      body: {
        code: 'installation_moved',
        message: 'The installation changed since you saw it.',
        details: {},
      },
    });
    const result = await cli(['disable', 'installation-compliance', '--reason', 'r', '--yes']);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(
      /^error\[EF0606\]: installation-compliance for tenant-a changed after it was shown/u,
    );
  });
});

/** The command context `eachform dev` hands the tenant mapping. */
function devContext() {
  const client = new ManagementClient({ apiUrl, token: TOKEN });
  return {
    env: {},
    home,
    stdout: () => {},
    stderr: () => {},
    sleep: async () => {},
    now: () => 0,
    readStdin: async () => '',
    cwd: app,
    client,
    json: false,
  };
}

const mapped = (studioEnabled: boolean) => ({
  id: ENV_ID,
  externalId: 'acme-dev',
  name: 'acme-dev',
  studioEnabled,
  createdAt: '2026-12-01T10:00:00Z',
});

describe('dev tenant', () => {
  const tenants = '/apps/shop/environments/development/tenants';

  it('maps it with Studio on', async () => {
    route(`PUT ${tenants}/acme-dev`, { status: 201, body: mapped(true) });
    const line = await mapDevTenant(devContext(), 'shop', 'development', 'acme-dev');
    expect(line).toBe('ok  dev tenant acme-dev mapped in shop/development (Studio on)');
    expect(JSON.parse(requests[0]?.body ?? '')).toEqual({ studio: true });
  });

  it('maps it without Studio when the token may not opt tenants in', async () => {
    route(
      `PUT ${tenants}/acme-dev`,
      { status: 403, body: { message: 'This action is unauthorized.' } },
      { status: 200, body: mapped(false) },
    );
    const line = await mapDevTenant(devContext(), 'shop', 'development', 'acme-dev');
    expect(line).toMatch(/^ok {2}dev tenant acme-dev mapped in shop\/development; Studio is off/u);
    expect(requests.map((request) => request.body)).toEqual(['{"studio":true}', '{}']);
  });

  it('leaves a production environment to the Console', async () => {
    route(`PUT ${tenants}/acme-dev`, {
      status: 409,
      body: { code: 'not_a_test_environment', message: 'not a test environment', details: {} },
    });
    const line = await mapDevTenant(devContext(), 'shop', 'development', 'acme-dev');
    expect(line).toContain('is not a test environment; map the tenant in the Console');
  });

  it('doctor fails an unmapped dev tenant (EF0164) and passes a mapped one', () => {
    const project = {
      root: app,
      path: join(app, 'eachform.json'),
      file: { app: 'shop', environment: 'development', dev: { tenant: 'acme-dev' } },
    };
    expect(devTenantFinding(project, [], 'shop/development')).toMatchObject({
      status: 'fail',
      code: 'EF0164',
    });
    expect(devTenantFinding(project, [mapped(false)], 'shop/development')).toMatchObject({
      status: 'warn',
    });
    expect(devTenantFinding(project, [mapped(true)], 'shop/development')).toMatchObject({
      status: 'ok',
      detail: 'acme-dev is mapped in shop/development (Studio on)',
    });
  });
});

const client = () => new ManagementClient({ apiUrl, token: TOKEN });

/** An `installations` warning: the sidebar needs `features.read`. */
const warning = (cause: 'not_granted' | 'not_requested') => ({
  code: 'unreachable_ui',
  tenant: 'acme',
  feature: 'notes',
  kind: 'slot',
  id: 'feature.details.sidebar',
  label: 'feature.details.sidebar',
  navigation: false,
  missing: [{ permission: 'features.read', cause }],
  message: `Its panel in feature.details.sidebar never shows: it needs features.read, which ${cause === 'not_granted' ? 'the installation does not grant' : 'the feature does not request'}.`,
  remedy:
    cause === 'not_granted'
      ? 'Grant features.read.'
      : 'Request features.read in the feature, then grant it.',
});

describe('doctor: installed UI that never shows (EF0165)', () => {
  const installations = 'GET /apps/shop/environments/development/installations';

  it('warns once per installed feature, with the remedy as the fix', async () => {
    route(installations, {
      status: 200,
      body: { installations: [], warnings: [warning('not_granted'), warning('not_requested')] },
    });
    const findings = await unreachableFindings(client(), 'shop', 'development');
    expect(findings).toEqual([
      expect.objectContaining({
        status: 'warn',
        code: 'EF0165',
        level: 1,
        detail: `notes for acme: ${warning('not_granted').message}`,
        fix: 'Grant features.read. From here: eachform ship <dir> --to acme --grant features.read',
      }),
      expect.objectContaining({
        status: 'warn',
        code: 'EF0165',
        fix: 'Request features.read in the feature, then grant it.',
      }),
    ]);
  });

  it('names the --collection and --operations an installed page needs', async () => {
    const page = {
      ...warning('not_granted'),
      kind: 'page',
      id: 'release-notes',
      missing: [],
      records: [
        { collection: 'notes', collectionGranted: true, operations: ['create'], granted: ['read'] },
      ],
      message: 'Its page “Release notes” never opens: it needs create on the notes collection.',
      remedy: 'Grant read and create on the notes collection.',
    };
    const other = {
      ...page,
      id: 'notes-board',
      records: [
        { collection: 'notes', collectionGranted: true, operations: ['list'], granted: ['read'] },
        { collection: 'drafts', collectionGranted: false, operations: [], granted: [] },
      ],
    };
    route(installations, { status: 200, body: { installations: [], warnings: [page, other] } });
    const findings = await unreachableFindings(client(), 'shop', 'development');
    expect(findings.map((finding) => finding.fix)).toEqual([
      'Grant read and create on the notes collection. From here: eachform ship <dir> --to acme --operations notes=read,list,create',
      'Grant read and create on the notes collection. From here: eachform ship <dir> --to acme --operations notes=read,list,create --collection drafts',
    ]);
  });

  it('passes when nothing is withheld, and skips when the list cannot be read', async () => {
    route(installations, { status: 200, body: { installations: [], warnings: [] } });
    expect(await unreachableFindings(client(), 'shop', 'development')).toMatchObject([
      { status: 'ok' },
    ]);
    routes.clear();
    route(installations, { status: 403, body: { message: 'Forbidden' } });
    expect(await unreachableFindings(client(), 'shop', 'development')).toMatchObject([
      { status: 'skip' },
    ]);
  });
});

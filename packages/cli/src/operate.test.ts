// The new operator commands and the project file against an in-test fake of the management API:
// target resolution from eachform.json, the summary and confirmation before a change, the old
// command forms with their deprecation notes, and the login/project URL check.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { digestJson } from '@eachform/protocol';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { run } from './cli.ts';
import type { CliIo } from './cli.ts';
import { buildSourceBundle } from './source-bundle.ts';

const TOKEN = 'efm_u_' + 'T'.repeat(44);
const APP = 'fieldservice';
const ENV = 'development';
const BUILD_ID = '0193a5b0-7e1c-7cc2-8b1a-6f0e5d4c3b2a';
const fixtures = new URL('../../../protocol/fixtures/', import.meta.url);
const fixture = (path: string): Record<string, unknown> =>
  Object(JSON.parse(readFileSync(new URL(path, fixtures), 'utf8')));

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}
const requests: Recorded[] = [];
const routes = new Map<string, { status: number; body?: unknown }>();
let server: Server;
let apiUrl: string;

beforeAll(async () => {
  server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      const recorded = {
        method: incoming.method ?? '',
        path: (incoming.url ?? '').replace(/^\/api\/v1/u, ''),
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      const answer = routes.get(`${recorded.method} ${recorded.path}`) ?? {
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
  home = mkdtempSync(join(tmpdir(), 'e7b-cli-'));
  app = join(home, 'app');
  mkdirSync(join(app, 'src'), { recursive: true });
  writeFileSync(
    join(app, 'eachform.json'),
    JSON.stringify({ app: APP, environment: ENV, server: 'src/eachform.ts' }),
  );
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

interface Result {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function cli(
  argv: readonly string[],
  options: { env?: Record<string, string>; cwd?: string; confirm?: boolean } = {},
): Promise<Result & { readonly asked: readonly string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const io: CliIo = {
    env: {
      XDG_CONFIG_HOME: join(home, 'config'),
      EACHFORM_API_URL: apiUrl,
      EACHFORM_TOKEN: TOKEN,
      ...options.env,
    },
    home,
    cwd: options.cwd ?? join(app, 'src'),
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    sleep: async () => {},
    now: () => 1_800_000_000_000,
    readStdin: async () => '',
    ...(options.confirm === undefined
      ? {}
      : {
          confirm: async (question: string) => {
            asked.push(question);
            return options.confirm === true;
          },
        }),
  };
  const code = await run(argv, io);
  return { code, stdout: out.join('\n'), stderr: err.join('\n'), asked };
}

const observed = fixture('valid/installation-state/observed.json');
const installations = `/apps/${APP}/environments/${ENV}/installations`;
const tenantPath = `${installations}/tenant-a/installation-compliance`;

describe('target resolution', () => {
  it('takes the app and environment from eachform.json above the working directory', async () => {
    routes.set(`GET ${installations}`, { status: 200, body: { installations: [observed] } });
    const result = await cli(['features']);
    expect(result.code).toBe(0);
    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      `GET ${installations}`,
    ]);
    expect(result.stdout).toContain('installation-compliance  1.1.0  1 tenant(s)');
  });

  it('lets flags and EACHFORM_APP/EACHFORM_ENVIRONMENT override the file', async () => {
    routes.set(`GET /apps/other/environments/staging/installations`, {
      status: 200,
      body: { installations: [] },
    });
    const flagged = await cli(['features', '--app', 'other', '--env', 'staging']);
    expect(flagged.code).toBe(0);
    const environment = await cli(['features'], {
      env: { EACHFORM_APP: 'other', EACHFORM_ENVIRONMENT: 'staging' },
    });
    expect(environment.code).toBe(0);
    expect(requests.map((request) => request.path)).toEqual([
      '/apps/other/environments/staging/installations',
      '/apps/other/environments/staging/installations',
    ]);
  });

  it('says to link when nothing names the app (EF0161)', async () => {
    const result = await cli(['features'], { cwd: home });
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^error\[EF0161\]: --app is required/u);
    expect(result.stderr).toContain('fix: Run `eachform link`');
    expect(requests).toEqual([]);
  });

  it('refuses to send the token to a control plane other than the linked one (EF0162)', async () => {
    writeFileSync(
      join(app, 'eachform.json'),
      JSON.stringify({ app: APP, environment: ENV, apiUrl: 'https://other.example' }),
    );
    mkdirSync(join(home, 'config', 'eachform'), { recursive: true });
    writeFileSync(
      join(home, 'config', 'eachform', 'config.json'),
      JSON.stringify({ apiUrl, token: TOKEN }),
      { mode: 0o600 },
    );
    const result = await cli(['features'], {
      env: { EACHFORM_API_URL: '', EACHFORM_TOKEN: '' },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^error\[EF0162\]: .*linked to https:\/\/other\.example/u);
    expect(requests).toEqual([]);
  });

  it('reports a broken eachform.json with EF0202', async () => {
    writeFileSync(join(app, 'eachform.json'), JSON.stringify({ app: APP, colour: 'blue' }));
    const result = await cli(['features']);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^error\[EF0202\]: .*unknown setting "colour"/u);
  });
});

describe('rollback and disable', () => {
  beforeEach(() => {
    routes.set(`GET ${installations}`, { status: 200, body: { installations: [observed] } });
    routes.set(`POST ${tenantPath}/rollback`, { status: 200, body: observed });
    routes.set(`POST ${tenantPath}/disable`, { status: 200, body: observed });
  });

  it('shows the change and stops without a terminal or --yes (exit 2, EF0003)', async () => {
    const result = await cli(['rollback', 'installation-compliance', '--reason', 'bad release']);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain(
      'Roll back installation-compliance for tenant-a in fieldservice/development: from 1.1.0',
    );
    expect(result.stderr).toMatch(/^error\[EF0003\]/u);
    expect(requests.map((request) => request.method)).toEqual(['GET']);
  });

  it('asks on a terminal and sends nothing on no (EF0004)', async () => {
    const result = await cli(['disable', 'installation-compliance', '--reason', 'x'], {
      confirm: false,
    });
    expect(result.code).toBe(1);
    expect(result.asked).toEqual(['Disable now?']);
    expect(result.stderr).toMatch(/^error\[EF0004\]/u);
    expect(requests.map((request) => request.method)).toEqual(['GET']);
  });

  it('sends the change after yes, or with --yes', async () => {
    const asked = await cli(['rollback', 'installation-compliance', '--reason', 'r1'], {
      confirm: true,
    });
    expect(asked.code).toBe(0);
    const yes = await cli(['rollback', 'installation-compliance', '--reason', 'r2', '--yes']);
    expect(yes.code).toBe(0);
    const posts = requests.filter((request) => request.method === 'POST');
    expect(posts.map((request) => [request.path, JSON.parse(request.body)])).toEqual([
      [`${tenantPath}/rollback`, { reason: 'r1' }],
      [`${tenantPath}/rollback`, { reason: 'r2' }],
    ]);
  });

  it('names the problem when the feature is not installed (EF0604)', async () => {
    const result = await cli(['disable', 'other-feature', '--reason', 'x', '--yes']);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^error\[EF0604\]/u);
  });

  it('keeps the old tenant-first form working, with a note naming the new one', async () => {
    const result = await cli(['disable', 'tenant-a', 'installation-compliance', '--reason', 'x']);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(
      'note: `eachform disable <tenant> <feature>` is deprecated and goes away in the next release; use: eachform disable installation-compliance --tenant tenant-a',
    );
    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      `POST ${tenantPath}/disable`,
    ]);
  });
});

describe('enable (ADR-0043)', () => {
  const off = { ...observed, state: 'disabled', turnedOffBy: 'provider' };

  it('turns an installation the provider turned off on again, bound to what it showed', async () => {
    routes.set(`GET ${installations}`, { status: 200, body: { installations: [off] } });
    routes.set(`POST ${tenantPath}/enable`, { status: 200, body: observed });
    const result = await cli(['enable', 'installation-compliance', '--reason', 'fixed', '--yes']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Turn installation-compliance 1.1.0 (sha256:cccc');
    const post = requests.find((request) => request.method === 'POST');
    expect(post?.path).toBe(`${tenantPath}/enable`);
    expect(JSON.parse(post?.body ?? '{}')).toEqual({ reason: 'fixed' });
  });

  it('says when the tenant turned it off in Studio, and what disabling it then does', async () => {
    const byTenant = { ...off, turnedOffBy: 'tenant' };
    routes.set(`GET ${installations}`, { status: 200, body: { installations: [byTenant] } });
    routes.set(`POST ${tenantPath}/disable`, { status: 200, body: { ...off } });
    const kept = await cli(['disable', 'installation-compliance', '--reason', 'incident', '--yes']);
    expect(kept.code).toBe(0);
    expect(kept.stdout).toContain(
      'they turned it off in Studio; after this only you can turn it on',
    );
    expect(kept.stdout).toContain('disabled (turned off by the provider)');
    const asked = await cli(['enable', 'installation-compliance', '--reason', 'x'], {
      confirm: false,
    });
    expect(asked.asked).toEqual(['Turn on now?']);
    expect(asked.stdout).toContain('they turn it on again there');
  });
});

describe('aliases', () => {
  it('runs installations list as before and prints the new form', async () => {
    routes.set(`GET ${installations}`, { status: 200, body: { installations: [observed] } });
    const result = await cli(['installations', 'list']);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('use: eachform features');
    expect(result.stdout).toContain('TENANT  FEATURE  DESIRED');
  });

  it('runs a renamed command (suites list) without a note, and the old name with one', async () => {
    routes.set(`GET /apps/${APP}/features/demo/suites`, { status: 200, body: { suites: [] } });
    const renamed = await cli(['suites', 'list', '--feature', 'demo']);
    const old = await cli(['suite', 'list', '--feature', 'demo']);
    expect(renamed.stderr).not.toContain('deprecated');
    expect(old.stderr).toContain('use: eachform suites list --feature demo');
    expect(requests.map((request) => request.path)).toEqual([
      `/apps/${APP}/features/demo/suites`,
      `/apps/${APP}/features/demo/suites`,
    ]);
  });

  it('prints JSON errors with --json', async () => {
    const result = await cli(['rollback', 'x', '--json', '--reason', 'r'], { cwd: home });
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: { code: 'EF0161', fix: expect.stringContaining('eachform link') },
    });
  });
});

describe('ship', () => {
  const envelope = fixture('signatures/envelopes/artifact.json');
  const digest = digestJson(envelope['payload']);

  function feature(): string {
    const dir = join(home, 'feature');
    mkdirSync(join(dir, 'hooks'), { recursive: true });
    writeFileSync(
      join(dir, 'feature.json'),
      JSON.stringify({
        protocol: 1,
        id: 'demo-feature',
        version: '2.0.0',
        permissions: ['jobs.read'],
      }),
    );
    writeFileSync(join(dir, 'hooks/before-complete.ts'), 'export {};\n');
    const built = buildSourceBundle(dir);
    routes.set(`POST /apps/${APP}/features/demo-feature/drafts`, {
      status: 201,
      body: { revision: 3, sourceDigest: built.sourceDigest },
    });
    routes.set(`POST /apps/${APP}/features/demo-feature/drafts/3/builds`, {
      status: 201,
      body: { buildRunId: BUILD_ID, state: 'queued' },
    });
    routes.set(`GET /builds/${BUILD_ID}`, {
      status: 200,
      body: { id: BUILD_ID, state: 'succeeded', attempts: 1, artifactDigest: digest },
    });
    routes.set(`POST /builds/${BUILD_ID}/approve`, { status: 200, body: envelope });
    routes.set(`PUT ${installations}/tenant-a/demo-feature`, { status: 200, body: observed });
    return dir;
  }

  it('builds, shows what it built, asks, then approves that digest and installs it', async () => {
    const dir = feature();
    const result = await cli(['ship', dir, '--to', 'tenant-a', '--grant', 'jobs.read'], {
      confirm: true,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('demo-feature 2.0.0 for fieldservice/development');
    expect(result.stdout).toContain(`  artifact:    ${digest}`);
    expect(result.stdout).toContain('  permissions: jobs.read');
    expect(result.asked).toEqual(['Approve demo-feature 2.0.0 and install it for 1 tenant(s)?']);
    const approve = requests.find((request) => request.path === `/builds/${BUILD_ID}/approve`);
    expect(JSON.parse(approve?.body ?? '{}')).toEqual({ artifactDigest: digest });
    const install = requests.find((request) => request.method === 'PUT');
    expect(JSON.parse(install?.body ?? '{}')).toEqual({
      artifactDigest: digest,
      grants: ['jobs.read'],
      collections: [],
    });
    // The control plane lists builds now (E7-d): ship keeps no local log.
    expect(existsSync(join(app, '.eachform', 'builds.json'))).toBe(false);
  });

  const checks = `POST /apps/${APP}/environments/${ENV}/installation-checks`;
  const sidebar = {
    code: 'unreachable_ui',
    feature: 'demo-feature',
    kind: 'slot',
    id: 'job.details.sidebar',
    label: 'job.details.sidebar',
    navigation: false,
    missing: [{ permission: 'jobs.read', cause: 'not_granted' }],
    message:
      'Its panel in job.details.sidebar never shows: it needs jobs.read, which the installation does not grant.',
    remedy: 'Grant jobs.read.',
  };

  it('warns before it asks about a panel the install would never show, and installs anyway', async () => {
    const dir = feature();
    routes.set(checks, { status: 200, body: { warnings: [sidebar] } });
    const result = await cli(['ship', dir, '--to', 'tenant-a'], { confirm: true });
    expect(result.code).toBe(0);
    const summary = result.stdout.slice(0, result.stdout.indexOf('approved '));
    expect(summary).toContain(
      '  warnings:    1 part(s) will never show (a warning: it still installs)',
    );
    expect(summary).toContain(`    ! ${sidebar.message}`);
    expect(summary).toContain('      fix: Grant jobs.read. (--grant jobs.read)');
    expect(result.asked).toHaveLength(1);
    const check = requests.find((request) => request.path.endsWith('/installation-checks'));
    expect(JSON.parse(check?.body ?? '{}')).toEqual({
      feature: 'demo-feature',
      artifactDigest: digest,
      grants: [],
      collections: [],
      collectionOperations: {},
    });
    // Asked before approving: the check comes first.
    expect(
      requests.findIndex((request) => request.path.endsWith('/installation-checks')),
    ).toBeLessThan(requests.findIndex((request) => request.path.endsWith('/approve')));
    expect(requests.some((request) => request.method === 'PUT')).toBe(true);
  });

  it('puts the warnings in --json, and says only what the feature lacks when approving alone', async () => {
    const dir = feature();
    const unrequested = {
      ...sidebar,
      id: 'job.footer',
      missing: [{ permission: 'jobs.write', cause: 'not_requested' }],
      message:
        'Its panel in job.footer never shows: it needs jobs.write, which the feature does not request.',
      remedy: 'Request jobs.write in the feature, then grant it.',
    };
    routes.set(checks, { status: 200, body: { warnings: [sidebar, unrequested] } });
    const json = await cli(['ship', dir, '--to', 'tenant-a', '--yes', '--json']);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout).warnings).toMatchObject([
      { id: 'job.details.sidebar', remedy: 'Grant jobs.read.' },
      { id: 'job.footer', missing: [{ permission: 'jobs.write', cause: 'not_requested' }] },
    ]);

    const alone = await cli(['ship', dir, '--yes']);
    expect(alone.stdout).toContain('1 part(s) will never show');
    expect(alone.stdout).toContain(unrequested.message);
    expect(alone.stdout).not.toContain(sidebar.message);
  });

  it('checks the records it grants and says which --collection and --operations a page needs', async () => {
    const dir = feature();
    const page = {
      ...sidebar,
      kind: 'page',
      id: 'release-notes',
      label: 'Release notes',
      navigation: true,
      missing: [],
      records: [
        {
          collection: 'notes',
          collectionGranted: true,
          operations: ['list', 'create'],
          granted: ['read'],
        },
      ],
      message:
        'Its page “Release notes” on custom.page never opens, nor its menu link: it needs list and create on the notes collection, which the installation does not grant.',
      remedy: 'Grant read, list and create on the notes collection.',
    };
    const panel = {
      ...sidebar,
      missing: [],
      records: [
        { collection: 'drafts', collectionGranted: false, operations: [], granted: [] },
        { collection: 'notes', collectionGranted: true, operations: ['update'], granted: ['read'] },
      ],
      message:
        'Its panel in job.details.sidebar never shows: it needs the drafts collection and update on the notes collection, which the installation does not grant.',
      remedy: 'Grant the drafts collection and read and update on the notes collection.',
    };
    routes.set(checks, { status: 200, body: { warnings: [page, panel] } });
    const result = await cli(
      ['ship', dir, '--to', 'tenant-a', '--collection', 'notes', '--operations', 'notes=read'],
      { confirm: true },
    );
    expect(result.code).toBe(0);
    const check = requests.find((request) => request.path.endsWith('/installation-checks'));
    expect(JSON.parse(check?.body ?? '{}')).toMatchObject({
      collections: ['notes'],
      collectionOperations: { notes: ['read'] },
    });
    const summary = result.stdout.slice(0, result.stdout.indexOf('approved '));
    expect(summary).toContain(
      '  warnings:    2 part(s) will never show (a warning: it still installs)',
    );
    // One --operations value per collection, with everything every warning needs.
    expect(summary).toContain(
      '      fix: Grant read, list and create on the notes collection. (--operations notes=read,list,create,update)',
    );
    expect(summary).toContain('(--collection drafts --operations notes=read,list,create,update)');
  });

  it('says it could not check when the control plane has no installation checks', async () => {
    const result = await cli(['ship', feature(), '--to', 'tenant-a', '--yes']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('  warnings:    not checked');
  });

  it('approves nothing without a terminal and without --yes (exit 2)', async () => {
    const result = await cli(['ship', feature(), '--to', 'tenant-a']);
    expect(result.code).toBe(2);
    expect(requests.some((request) => request.path.endsWith('/approve'))).toBe(false);
  });

  it('stops when the build produced another digest than --digest pins (EF0602)', async () => {
    const other = `sha256:${'a'.repeat(64)}`;
    const result = await cli(['ship', feature(), '--digest', other, '--yes']);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^error\[EF0602\]/mu);
    expect(requests.some((request) => request.path.endsWith('/approve'))).toBe(false);
  });
});

describe('help', () => {
  it('shows the integrator commands first and the rest under help all', async () => {
    const first = await cli(['--help']);
    expect(first.stdout).toContain('Add Eachform to your app');
    expect(first.stdout).not.toContain('Operating');
    const all = await cli(['help', 'all']);
    expect(all.stdout).toContain('Operating (asks before changing anything');
    expect(all.stdout).toContain('installations list → features');
  });
});

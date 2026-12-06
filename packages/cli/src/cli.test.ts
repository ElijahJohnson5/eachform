// The `eachform` CLI against an in-test fake of the management API (`/api/v1`): every request is
// recorded with its headers and body, every route answers what the test sets.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { canonicalize, digestJson } from '@eachform/protocol';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { run } from './cli.ts';
import type { CliIo } from './cli.ts';
import { ManagementClient, parseApiUrl } from './http.ts';

const TOKEN = 'efm_u_' + 'T'.repeat(44);
const APP = 'fieldservice';
const ENV = 'development';
const BUILD_ID = '0193a5b0-7e1c-7cc2-8b1a-6f0e5d4c3b2a';
const fixtures = new URL('../../../protocol/fixtures/', import.meta.url);
/** A JSON object fixture. */
function fixtureObject(path: string): Record<string, unknown> {
  const value = fixture(path);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${path} is not an object`);
  }
  return Object.fromEntries(Object.entries(value));
}
const fixture = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(path, fixtures), 'utf8'));

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

interface Answer {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

type Route = (request: Recorded) => Answer;

let server: Server;
let apiUrl: string;
const requests: Recorded[] = [];
const routes = new Map<string, Route | Answer[]>();

/** Answers for `METHOD /path` (relative to /api/v1): one function, or a queue of answers. */
function on(route: string, answer: Route | Answer | Answer[]): void {
  routes.set(route, typeof answer === 'function' || Array.isArray(answer) ? answer : () => answer);
}

beforeAll(async () => {
  server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      const recorded: Recorded = {
        method: incoming.method ?? '',
        path: (incoming.url ?? '').replace(/^\/api\/v1/u, ''),
        headers: incoming.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      const route = routes.get(`${recorded.method} ${recorded.path}`);
      const answer: Answer =
        route === undefined
          ? { status: 404, body: { message: 'Not Found' } }
          : Array.isArray(route)
            ? ((route.length > 1 ? route.shift() : route[0]) ?? { status: 500 })
            : route(recorded);
      const bytes = answer.body === undefined ? '' : JSON.stringify(answer.body);
      response.writeHead(answer.status, {
        ...(bytes ? { 'content-type': 'application/json' } : {}),
        ...answer.headers,
      });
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
let clock: number;
let sleeps: number[];

beforeEach(() => {
  requests.length = 0;
  routes.clear();
  home = mkdtempSync(join(tmpdir(), 'p3s-cli-'));
  clock = 1_800_000_000_000;
  sleeps = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

interface Result {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function cli(
  argv: readonly string[],
  options: { env?: Record<string, string>; stdin?: string; now?: number } = {},
): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    env: { XDG_CONFIG_HOME: join(home, 'config'), ...options.env },
    home,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => options.now ?? clock,
    readStdin: async () => options.stdin ?? '',
  };
  const code = await run(argv, io);
  return { code, stdout: out.join('\n'), stderr: err.join('\n') };
}

/** Runs with the token and URL in the environment (as CI would). */
function authed(argv: readonly string[], options: { now?: number } = {}): Promise<Result> {
  return cli(argv, { env: { EACHFORM_API_URL: apiUrl, EACHFORM_TOKEN: TOKEN }, ...options });
}

const configFile = (): string => join(home, 'config', 'eachform', 'config.json');

function expectNoToken(result: Result): void {
  expect(result.stdout).not.toContain(TOKEN);
  expect(result.stderr).not.toContain(TOKEN);
}

function contractFile(): string {
  const bundle = fixtureObject('valid/contract-bundle/empty-sections.json');
  const file = join(home, 'contract.json');
  writeFileSync(file, JSON.stringify({ ...bundle, appId: APP, environment: ENV }, null, 2));
  return file;
}

function featureDir(): string {
  const dir = join(home, 'feature');
  mkdirSync(join(dir, 'hooks'), { recursive: true });
  writeFileSync(join(dir, 'feature.json'), JSON.stringify({ protocol: 1, id: 'demo-feature' }));
  writeFileSync(join(dir, 'hooks/before-complete.ts'), 'export {};\n');
  writeFileSync(join(dir, 'package.json'), '{}');
  return dir;
}

describe('login and logout', () => {
  it('checks the token with GET /me and says who it is', async () => {
    on('GET /me', {
      status: 200,
      body: {
        kind: 'user_token',
        credential: { id: 'c', name: 'laptop', prefix: 'efm_u_TTTTTT', scopes: [] },
        user: { id: 1, name: 'Ada', email: 'ada@acme.test' },
        organization: { id: 'o', slug: 'acme', name: 'Acme' },
        role: 'engineer',
      },
    });
    const result = await cli(['login', '--api-url', apiUrl, '--token-stdin'], {
      stdin: `${TOKEN}\n`,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`logged in to ${apiUrl} as ada@acme.test in acme (engineer)`);
    expectNoToken(result);
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /me']);
  });

  it.each(['runtime', 'build_worker'])('refuses a %s credential found by GET /me', async (kind) => {
    on('GET /me', { status: 200, body: { kind, credential: {} } });
    const result = await cli(['login', '--api-url', apiUrl, '--token', TOKEN]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/not a CLI token/);
    expect(existsSync(configFile())).toBe(false);
  });

  it('falls back to the older probe without GET /me and stores the token with mode 0600', async () => {
    on(`GET /builds/00000000-0000-7000-8000-000000000000`, {
      status: 404,
      body: { message: 'Not Found' },
    });
    const result = await cli(['login', '--api-url', apiUrl, '--token-stdin'], {
      stdin: `${TOKEN}\n`,
    });
    expect(result.code).toBe(0);
    expectNoToken(result);
    const [me, probe] = requests;
    expect(me?.path).toBe('/me');
    expect(probe?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(probe?.headers['x-trace-id']).toMatch(/^[0-9a-f]{32}$/);
    expect(statSync(configFile()).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(configFile())).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(configFile(), 'utf8'))).toEqual({ apiUrl, token: TOKEN });

    // The stored settings are used without flags or environment.
    on(`GET /builds/${BUILD_ID}`, {
      status: 200,
      body: fixture('valid/build-status/running-absent.json'),
    });
    const status = await cli(['build', 'status', BUILD_ID]);
    expect(status.code).toBe(0);
    expect(requests.at(-1)?.headers.authorization).toBe(`Bearer ${TOKEN}`);

    expect((await cli(['logout'])).stdout).toMatch(/logged out/);
    expect(existsSync(configFile())).toBe(false);
    expect((await cli(['build', 'status', BUILD_ID])).stderr).toMatch(/no management URL/);
  });

  it.each([
    [401, /rejected the token/],
    [403, /not a CLI token/],
  ] as const)('saves nothing when the probe answers %i', async (status, message) => {
    on('GET /me', { status, body: { message: 'x' } });
    const result = await cli(['login', '--api-url', apiUrl, '--token', TOKEN]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(message);
    expect(result.stderr).toContain(`trace id: ${String(requests[0]?.headers['x-trace-id'])}`);
    expectNoToken(result);
    expect(existsSync(configFile())).toBe(false);
  });

  it('refuses a config file that group or others can read, or a symlink', async () => {
    mkdirSync(dirname(configFile()), { recursive: true });
    writeFileSync(configFile(), JSON.stringify({ apiUrl, token: TOKEN }));
    chmodSync(configFile(), 0o644);
    const loose = await cli(['build', 'status', BUILD_ID]);
    expect(loose.code).toBe(1);
    expect(loose.stderr).toMatch(/group or others can access it \(mode 0644\).*chmod 600/);
    expectNoToken(loose);
    expect(requests).toHaveLength(0);

    chmodSync(configFile(), 0o600);
    const real = join(home, 'real.json');
    writeFileSync(real, JSON.stringify({ apiUrl, token: TOKEN }), { mode: 0o600 });
    rmSync(configFile());
    symlinkSync(real, configFile());
    expect((await cli(['build', 'status', BUILD_ID])).stderr).toMatch(/it is a symlink/);
  });

  it('prefers flags over the environment over the config file', async () => {
    mkdirSync(dirname(configFile()), { recursive: true, mode: 0o700 });
    writeFileSync(
      configFile(),
      JSON.stringify({ apiUrl: 'http://127.0.0.1:9', token: 'efm_u_' + 'C'.repeat(44) }),
      {
        mode: 0o600,
      },
    );
    on(`GET /builds/${BUILD_ID}`, {
      status: 200,
      body: fixture('valid/build-status/running-absent.json'),
    });
    const viaEnv = await cli(['build', 'status', BUILD_ID], {
      env: { EACHFORM_API_URL: apiUrl, EACHFORM_TOKEN: TOKEN },
    });
    expect(viaEnv.code).toBe(0);
    expect(requests.at(-1)?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const viaFlag = await cli(['build', 'status', BUILD_ID, '--api-url', apiUrl]);
    expect(viaFlag.code).toBe(0);
    expect(requests.at(-1)?.headers.authorization).toBe(`Bearer efm_u_${'C'.repeat(44)}`);
  });
});

describe('transport', () => {
  it('refuses plain http to a host that is not loopback unless allowed', async () => {
    expect(() => parseApiUrl('http://control.example')).toThrow(/token would travel unencrypted/);
    expect(parseApiUrl('http://control.example', true).host).toBe('control.example');
    expect(parseApiUrl('http://localhost:8000/').href).toBe('http://localhost:8000/');
    expect(() => parseApiUrl('https://user:pw@control.example')).toThrow(/credentials/);
    const result = await cli(['build', 'status', BUILD_ID], {
      env: { EACHFORM_API_URL: 'http://control.example', EACHFORM_TOKEN: TOKEN },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/--allow-plain-http/);
  });

  it('speaks TLS 1.3 with X25519MLKEM768 only over https', () => {
    const client = new ManagementClient({ apiUrl: 'https://control.example', token: TOKEN });
    expect(client.tlsOptions).toMatchObject({
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ecdhCurve: 'X25519MLKEM768',
      rejectUnauthorized: true,
    });
  });

  it('never follows a redirect (the token stays with the API host)', async () => {
    on(`GET /builds/${BUILD_ID}`, {
      status: 302,
      headers: { location: 'http://127.0.0.1:9/steal' },
    });
    const result = await authed(['build', 'status', BUILD_ID]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/redirects are not followed/);
    expect(requests).toHaveLength(1);
  });

  it('bounds the response size', async () => {
    on('GET /big', { status: 200, body: { pad: 'x'.repeat(5000) } });
    const client = new ManagementClient({ apiUrl, token: TOKEN, maxResponseBytes: 1024 });
    await expect(client.request('GET', '/big', { expect: [200] })).rejects.toThrow(
      /larger than 1024 bytes/,
    );
  });

  it.each([
    [401, 'Unauthenticated.', /token was rejected/],
    [403, 'The credential lacks the required scope.', /lacks the scope/],
    [404, 'Not Found', /Not found, or not in your organization/],
    [409, 'The environment has no active contract.', /conflicts with the current state/],
    [413, 'Too large.', /too large/],
    [422, 'The bundle is invalid.', /refused the input/],
    [503, 'Signing keys are not configured.', /signing keys/],
  ] as const)(
    'maps HTTP %i to an actionable error with the trace id',
    async (status, message, hint) => {
      on(`GET /builds/${BUILD_ID}`, { status, body: { message } });
      const result = await authed(['build', 'status', BUILD_ID]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`HTTP ${status}. ${message}`);
      expect(result.stderr).toMatch(hint);
      expect(result.stderr).toContain(`trace id: ${String(requests[0]?.headers['x-trace-id'])}`);
    },
  );

  it('cleans control characters out of server text', async () => {
    on(`GET /builds/${BUILD_ID}`, { status: 422, body: { message: 'bad \u001b[31mred\u001b[0m' } });
    const result = await authed(['build', 'status', BUILD_ID]);
    expect(result.stderr).not.toContain('\u001b');
    expect(result.stderr).toContain('bad ?[31mred?[0m');
  });

  it('reports usage errors with exit code 2 and sends nothing', async () => {
    expect((await authed(['install', 'tenant-a', 'demo', '--app', APP])).code).toBe(2);
    expect((await authed(['build', 'status', 'not-a-uuid'])).code).toBe(2);
    expect(
      (await authed(['contracts', 'push', 'x.json', '--app', APP, '--env', ENV, '--bogus'])).code,
    ).toBe(2);
    expect((await authed(['release', 'approve', BUILD_ID])).stderr).toMatch(/--digest is required/);
    expect((await authed(['frobnicate'])).code).toBe(2);
    expect(requests).toHaveLength(0);
  });
});

describe('contracts', () => {
  it('pushes the canonical bundle and checks the digest the control plane recorded', async () => {
    const file = contractFile();
    const bundle: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const digest = digestJson(bundle);
    on(`POST /apps/${APP}/environments/${ENV}/contracts`, {
      status: 201,
      body: { id: BUILD_ID, digest },
    });
    const result = await authed(['contracts', 'push', file, '--app', APP, '--env', ENV]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`registered contract ${digest}`);
    expect(requests[0]?.body).toBe(canonicalize(bundle));
    expect(requests[0]?.headers['content-type']).toBe('application/json');

    on(`POST /apps/${APP}/environments/${ENV}/contracts`, {
      status: 200,
      body: { id: BUILD_ID, digest: `sha256:${'0'.repeat(64)}` },
    });
    const mismatch = await authed(['contracts', 'push', file, '--app', APP, '--env', ENV]);
    expect(mismatch.code).toBe(1);
    expect(mismatch.stderr).toMatch(/but the local digest is/);
  });

  it('refuses a bundle for another app or environment before sending', async () => {
    const result = await authed([
      'contracts',
      'push',
      contractFile(),
      '--app',
      APP,
      '--env',
      'production',
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/is for app fieldservice, environment development/);
    expect(requests).toHaveLength(0);
  });

  it('activates a contract by digest', async () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    on(`POST /apps/${APP}/environments/${ENV}/contracts/${digest}/activate`, { status: 204 });
    const result = await authed(['contracts', 'activate', digest, '--app', APP, '--env', ENV]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`activated contract ${digest}`);
  });
});

describe('feature push', () => {
  it('pushes a draft, prints revision and source digest, and is idempotent', async () => {
    const dir = featureDir();
    let revision = 0;
    const seen = new Map<string, number>();
    on(`POST /apps/${APP}/features/demo-feature/drafts`, (request) => {
      const digest = digestJson(JSON.parse(request.body));
      const known = seen.get(digest);
      if (known !== undefined)
        return { status: 200, body: { revision: known, sourceDigest: digest } };
      revision += 1;
      seen.set(digest, revision);
      return { status: 201, body: { revision, sourceDigest: digest } };
    });
    const first = await authed(['feature', 'push', dir, '--app', APP]);
    expect(first.code).toBe(0);
    expect(first.stdout).toMatch(/pushed demo-feature revision 1/);
    expect(first.stdout).toMatch(/source: sha256:[0-9a-f]{64}/);
    expect(first.stderr).toMatch(/not packed .*package.json/);
    const again = await authed(['feature', 'push', dir, '--app', APP]);
    expect(again.stdout).toMatch(/unchanged: demo-feature revision 1/);
    const sent = JSON.parse(requests[0]?.body ?? '{}');
    expect(Object.keys(sent.files)).toEqual(['feature.json', 'hooks/before-complete.ts']);
  });

  it('refuses a symlink on the layout without sending anything', async () => {
    const dir = featureDir();
    symlinkSync('/etc/hostname', join(dir, 'hooks/evil.ts'));
    const result = await authed(['feature', 'push', dir, '--app', APP]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/hooks\/evil.ts is a symlink/);
    expect(requests).toHaveLength(0);
  });
});

describe('builds', () => {
  const succeeded = fixtureObject('valid/build-status/succeeded.json');
  const failedReport = {
    protocol: 1,
    outcome: 'failed',
    stages: [
      { name: 'validate', outcome: 'succeeded', durationMs: 3 },
      { name: 'compile', outcome: 'failed', durationMs: 812 },
      { name: 'test', outcome: 'skipped', durationMs: 0 },
    ],
    diagnostics: [
      {
        severity: 'error',
        file: 'hooks/before-complete.ts',
        line: 2,
        column: 8,
        code: 'compile.failed',
        message: 'Could not resolve "node:fs"',
      },
    ],
    tests: [],
    reproducible: null,
  };

  it('starts a build and waits for it, printing stages, tests and the artifact', async () => {
    on(`POST /apps/${APP}/features/demo-feature/drafts/3/builds`, {
      status: 201,
      body: { buildRunId: BUILD_ID, state: 'queued' },
    });
    on(`GET /builds/${BUILD_ID}`, [
      { status: 200, body: { id: BUILD_ID, state: 'queued', attempts: 0 } },
      { status: 200, body: { id: BUILD_ID, state: 'running', attempts: 1 } },
      { status: 200, body: { ...succeeded, id: BUILD_ID } },
    ]);
    const result = await authed([
      'build',
      'start',
      '--app',
      APP,
      '--feature',
      'demo-feature',
      '--revision',
      '3',
      '--env',
      ENV,
      '--wait',
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({ environment: ENV });
    expect(result.stderr).toMatch(/queued[\s\S]*running[\s\S]*succeeded/);
    expect(result.stdout).toMatch(/stages: validate succeeded/);
    expect(result.stdout).toContain(`artifact: ${String(succeeded['artifactDigest'])}`);
    expect(result.stdout).toContain(`eachform release approve ${BUILD_ID} --digest`);
    expect(sleeps).toEqual([2000, 2000]);
  });

  it('exits non-zero for a failed build and prints its diagnostics', async () => {
    on(`GET /builds/${BUILD_ID}`, {
      status: 200,
      body: {
        id: BUILD_ID,
        state: 'failed',
        attempts: 1,
        artifactDigest: null,
        report: failedReport,
      },
    });
    const result = await authed(['build', 'status', BUILD_ID]);
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/compile failed \(812 ms\)/);
    expect(result.stdout).toContain(
      'error hooks/before-complete.ts:2:8 compile.failed: Could not resolve "node:fs"',
    );
    expect(result.stderr).toMatch(/build .* failed/);
  });

  it('gives up waiting after --timeout', async () => {
    on(`GET /builds/${BUILD_ID}`, {
      status: 200,
      body: { id: BUILD_ID, state: 'running', attempts: 1 },
    });
    const result = await authed(['build', 'status', BUILD_ID, '--wait', '--timeout', '5']);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/still running after 5 s/);
  });

  it('rejects an answer that is not a build-status document', async () => {
    on(`GET /builds/${BUILD_ID}`, { status: 200, body: { id: BUILD_ID, state: 'exploded' } });
    const result = await authed(['build', 'status', BUILD_ID]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/not a valid build-status/);
  });
});

describe('release approve', () => {
  const envelope = fixtureObject('signatures/envelopes/artifact.json');
  const digest = digestJson(envelope['payload']);
  const vectors = fixtureObject('signatures/vectors.json');
  const vectorNow = Date.parse('2026-12-03T10:00:00Z');

  it('checks the digest against the build, approves exactly it and prints the envelope digest', async () => {
    on(`GET /builds/${BUILD_ID}`, {
      status: 200,
      body: { id: BUILD_ID, state: 'succeeded', attempts: 1, artifactDigest: digest },
    });
    on(`POST /builds/${BUILD_ID}/approve`, { status: 200, body: envelope });
    const trustRoot = join(home, 'trust-root.json');
    writeFileSync(trustRoot, JSON.stringify(Reflect.get(Object(vectors['trustRoots']), 'default')));
    const result = await authed(
      ['release', 'approve', BUILD_ID, '--digest', digest, '--trust-root', trustRoot],
      { now: vectorNow },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(requests[1]?.body ?? '{}')).toEqual({ artifactDigest: digest });
    expect(result.stdout).toContain(`approved artifact ${digest}`);
    expect(result.stdout).toContain(`signed envelope: ${digestJson(envelope)}`);
    const manifest = Reflect.get(
      Object(Reflect.get(Object(envelope['payload']), 'manifest')),
      'digest',
    );
    expect(result.stdout).toContain(`manifest ${String(manifest)}`);
    expect(result.stdout).toMatch(/verified under root: /);
  });

  it('refuses a digest the build did not produce, without approving', async () => {
    on(`GET /builds/${BUILD_ID}`, {
      status: 200,
      body: { id: BUILD_ID, state: 'succeeded', attempts: 1, artifactDigest: digest },
    });
    const other = `sha256:${'b'.repeat(64)}`;
    const result = await authed(['release', 'approve', BUILD_ID, '--digest', other]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/digest mismatch.*Nothing was approved/);
    expect(requests.map((r) => r.method)).toEqual(['GET']);
  });

  it('refuses an envelope that signs another artifact', async () => {
    const other = `sha256:${'c'.repeat(64)}`;
    on(`GET /builds/${BUILD_ID}`, {
      status: 200,
      body: { id: BUILD_ID, state: 'succeeded', attempts: 1, artifactDigest: other },
    });
    on(`POST /builds/${BUILD_ID}/approve`, { status: 200, body: envelope });
    const result = await authed(['release', 'approve', BUILD_ID, '--digest', other]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/does not sign artifact/);
  });
});

describe('installations', () => {
  const observed = fixtureObject('valid/installation-state/observed.json');
  const tenant = String(observed['tenant']);
  const feature = String(observed['feature']);
  const base = `/apps/${APP}/environments/${ENV}/installations/${encodeURIComponent(tenant)}/${feature}`;

  it('installs with sorted, unique grants and collections', async () => {
    on(`PUT ${base}`, { status: 200, body: observed });
    const artifact = String(observed['artifact']);
    const result = await authed([
      'install',
      tenant,
      feature,
      '--app',
      APP,
      '--env',
      ENV,
      '--artifact',
      artifact,
      '--grant',
      'jobs.read',
      '--grant',
      'inspections.write',
      '--grant',
      'jobs.read',
      '--collection',
      'inspections',
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({
      artifactDigest: artifact,
      grants: ['inspections.write', 'jobs.read'],
      collections: ['inspections'],
    });
    expect(result.stdout).toContain(`${tenant} ${feature}: ${String(observed['state'])}`);
    expect(result.stdout).toMatch(/observed: generation \d+/);
  });

  it('grants record operations per collection with --operations', async () => {
    const withOperations = fixtureObject('valid/installation-state/collection-operations.json');
    on(`PUT ${base}`, { status: 200, body: withOperations });
    const artifact = String(observed['artifact']);
    const install = (...extra: string[]) =>
      authed([
        'install',
        tenant,
        feature,
        '--app',
        APP,
        '--env',
        ENV,
        '--artifact',
        artifact,
        '--collection',
        'inspections',
        ...extra,
      ]);
    const result = await install('--operations', 'inspections=update,read,list,read');
    expect(result.code).toBe(0);
    expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({
      artifactDigest: artifact,
      grants: [],
      collections: ['inspections'],
      collectionOperations: { inspections: ['list', 'read', 'update'] },
    });
    expect(result.stdout).toContain('record operations: inspections (list, read)');
    for (const bad of ['inspections', 'inspections=delete', 'inspections=', 'Bad=read']) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal after another
      expect({ bad, code: (await install('--operations', bad)).code }).toEqual({ bad, code: 2 });
    }
    expect(
      (await install('--operations', 'inspections=read', '--operations', 'inspections=list')).code,
    ).toBe(2);
    // One install; after it, the summary asks which UI would never show (installation-checks).
    expect(requests.filter((request) => request.method === 'PUT')).toHaveLength(1);
  });

  it.each(['disable', 'rollback'] as const)('%s needs a reason and sends it', async (action) => {
    expect((await authed([action, tenant, feature, '--app', APP, '--env', ENV])).code).toBe(2);
    on(`POST ${base}/${action}`, { status: 200, body: observed });
    const result = await authed([
      action,
      tenant,
      feature,
      '--app',
      APP,
      '--env',
      ENV,
      '--reason',
      'customer asked',
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(requests.at(-1)?.body ?? '{}')).toEqual({ reason: 'customer asked' });
  });

  it('lists desired against observed state', async () => {
    const never = fixture('valid/installation-state/never-observed.json');
    on(`GET /apps/${APP}/environments/${ENV}/installations`, {
      status: 200,
      body: { installations: [observed, never] },
    });
    const result = await authed(['installations', 'list', '--app', APP, '--env', ENV]);
    expect(result.code).toBe(0);
    expect(result.stdout.split('\n')).toHaveLength(3);
    expect(result.stdout).toMatch(/none +no|none  no/);
    const json = await authed(['installations', 'list', '--app', APP, '--env', ENV, '--json']);
    expect(JSON.parse(json.stdout).installations).toHaveLength(2);
  });

  it('explains a control plane without the list route', async () => {
    on(`GET /apps/${APP}/environments/${ENV}/installations`, { status: 405 });
    const result = await authed(['installations', 'list', '--app', APP, '--env', ENV]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/does not have that route yet/);
  });

  it('names both causes of the 404 the web fallback and an unknown environment share', async () => {
    on(`GET /apps/${APP}/environments/${ENV}/installations`, {
      status: 404,
      body: { message: 'Not Found' },
    });
    const result = await authed(['installations', 'list', '--app', APP, '--env', ENV]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/Check the app and environment; if they are right/);
  });

  it('explains the web fallback error the management app answers today', async () => {
    on(`GET /apps/${APP}/environments/${ENV}/installations`, {
      status: 500,
      body: { message: 'Server Error' },
    });
    const result = await authed(['installations', 'list', '--app', APP, '--env', ENV]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/answered HTTP 500 .*does not have that route yet/);
    expect(result.stderr).toMatch(/trace id: /);
  });
});

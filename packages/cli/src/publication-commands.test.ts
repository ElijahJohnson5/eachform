// `eachform studio offer` and `eachform publication …` (ADR-0020) against a fake management API.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { run } from './cli.ts';

const TOKEN = 'efm_u_' + 'T'.repeat(44);
const ENV_PATH = '/apps/fieldservice/environments/development';
const BUILD_ID = '0193a5b0-7e1c-7cc2-8b1a-6f0e5d4c3b2a';
const REQUEST_ID = '0193a5b0-7e1c-7cc2-8b1a-6f0e5d4c3b2b';
const ARTIFACT = `sha256:${'a'.repeat(64)}`;
const BINDING = `sha256:${'b'.repeat(64)}`;

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

let server: Server;
let apiUrl: string;
let home: string;
const requests: Recorded[] = [];
const answers = new Map<string, { status: number; body: unknown }>();

beforeAll(async () => {
  server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      const path = (incoming.url ?? '').replace(/^\/api\/v1/u, '');
      requests.push({
        method: incoming.method ?? '',
        path,
        body: Buffer.concat(chunks).toString(),
      });
      const answer = answers.get(`${incoming.method} ${path}`) ?? {
        status: 404,
        body: { message: 'Not Found' },
      };
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  apiUrl = `http://127.0.0.1:${address.port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  requests.length = 0;
  answers.clear();
  home = mkdtempSync(join(tmpdir(), 'eachform-publication-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function cli(argv: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, {
    env: { XDG_CONFIG_HOME: join(home, 'config'), EACHFORM_API_URL: apiUrl, EACHFORM_TOKEN: TOKEN },
    home,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    sleep: async () => {},
    now: () => 0,
    readStdin: async () => '',
  });
  return { code, stdout: out.join('\n'), stderr: err.join('\n') };
}

const APP_ENV = ['--app', 'fieldservice', '--env', 'development'];

describe('studio offer', () => {
  it('sends the build, digest and fixtures', async () => {
    const fixtures = join(home, 'preview.json');
    writeFileSync(fixtures, JSON.stringify({ fixtures: 1, feature: 'equipment-management' }));
    answers.set(`POST ${ENV_PATH}/studio-offers`, {
      status: 201,
      body: {
        id: REQUEST_ID,
        feature: 'equipment-management',
        version: '1.1.0',
        fixturesDigest: BINDING,
      },
    });
    const result = await cli([
      'studio',
      'offer',
      BUILD_ID,
      ...APP_ENV,
      '--digest',
      ARTIFACT,
      '--fixtures',
      fixtures,
    ]);
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toContain('offered equipment-management 1.1.0');
    expect(JSON.parse(requests[0]?.body ?? '')).toEqual({
      buildId: BUILD_ID,
      artifactDigest: ARTIFACT,
      fixtures: { fixtures: 1, feature: 'equipment-management' },
    });
  });

  it('checks its arguments before calling the API', async () => {
    const result = await cli([
      'studio',
      'offer',
      'not-a-uuid',
      ...APP_ENV,
      '--digest',
      ARTIFACT,
      '--fixtures',
      'x',
    ]);
    expect(result.code).toBe(2);
    const missing = await cli([
      'studio',
      'offer',
      BUILD_ID,
      ...APP_ENV,
      '--digest',
      ARTIFACT,
      '--fixtures',
      join(home, 'nope.json'),
    ]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('cannot read the preview fixtures');
    expect(requests).toHaveLength(0);
  });
});

describe('publication', () => {
  it('lists requests', async () => {
    answers.set(`GET ${ENV_PATH}/publication-requests`, {
      status: 200,
      body: {
        requests: [
          {
            id: REQUEST_ID,
            state: 'awaiting_approval',
            tenant: 'tenant-a',
            feature: 'equipment-management',
            version: '1.1.0',
            origin: 'studio_draft',
            artifactDigest: ARTIFACT,
            bindingDigest: BINDING,
          },
        ],
      },
    });
    const result = await cli(['publication', 'list', ...APP_ENV]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      `${REQUEST_ID}  awaiting_approval  tenant-a  equipment-management  1.1.0  studio_draft  ${ARTIFACT}`,
    );
  });

  it('approves exactly the quoted artifact and binding', async () => {
    answers.set(`POST ${ENV_PATH}/publication-requests/${REQUEST_ID}/approve`, {
      status: 200,
      body: {
        state: 'approved',
        tenant: 'tenant-a',
        feature: 'equipment-management',
        version: '1.1.0',
      },
    });
    const result = await cli([
      'publication',
      'approve',
      REQUEST_ID,
      ...APP_ENV,
      '--digest',
      ARTIFACT,
      '--binding',
      BINDING,
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('approved equipment-management 1.1.0 for tenant-a');
    expect(JSON.parse(requests[0]?.body ?? '')).toEqual({
      artifactDigest: ARTIFACT,
      bindingDigest: BINDING,
    });
  });

  it('reports a stale approval as a refusal with the reason', async () => {
    answers.set(`POST ${ENV_PATH}/publication-requests/${REQUEST_ID}/approve`, {
      status: 409,
      body: {
        code: 'stale_approval',
        message: 'This request is out of date and cannot be approved.',
      },
    });
    const result = await cli([
      'publication',
      'approve',
      REQUEST_ID,
      ...APP_ENV,
      '--digest',
      ARTIFACT,
      '--binding',
      BINDING,
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('refused: This request is out of date and cannot be approved.');
  });

  it('refuses with a reason', async () => {
    answers.set(`POST ${ENV_PATH}/publication-requests/${REQUEST_ID}/refuse`, {
      status: 200,
      body: { state: 'refused', tenant: 'tenant-a' },
    });
    expect(
      (await cli(['publication', 'refuse', REQUEST_ID, ...APP_ENV, '--reason', ' '])).code,
    ).toBe(2);
    const result = await cli([
      'publication',
      'refuse',
      REQUEST_ID,
      ...APP_ENV,
      '--reason',
      'Not yet',
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(requests[0]?.body ?? '')).toEqual({ reason: 'Not yet' });
  });
});

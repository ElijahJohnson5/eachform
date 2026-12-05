// `eachform suite …`, `evidence show`, `--evidence` on approvals and `guard-rollout report`
// (ADR-0026) against a fake management API.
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
const EVIDENCE = `sha256:${'e'.repeat(64)}`;
const SUITE_DIGEST = `sha256:${'d'.repeat(64)}`;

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
  home = mkdtempSync(join(tmpdir(), 'eachform-evidence-'));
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

const BUILD_REPORT = {
  buildId: BUILD_ID,
  artifactDigest: ARTIFACT,
  evidence: [
    {
      digest: EVIDENCE,
      hook: 'job.beforeComplete',
      suite: { revision: 2, digest: SUITE_DIGEST },
      contract: `sha256:${'c'.repeat(64)}`,
      outcome: 'failed',
      passed: 19,
      total: 20,
      failures: ['commercial 250001: evidence, no approval'],
    },
  ],
  approval: {
    state: 'failed',
    code: 'evidence_failed',
    reason: 'The provider suite for job.beforeComplete (revision 2) failed on artifact …',
  },
};

describe('suite push and list', () => {
  it('sends the suite document as it is and says what happens next', async () => {
    const file = join(home, 'suite.json');
    const suite = {
      protocol: 1,
      guards: [{ name: 'a', hook: 'job.beforeComplete', input: {}, expect: { allowed: true } }],
    };
    writeFileSync(file, JSON.stringify(suite, null, 2));
    answers.set('POST /apps/fieldservice/features/installation-compliance/suites', {
      status: 201,
      body: { hook: 'job.beforeComplete', revision: 1, digest: SUITE_DIGEST, cases: 1 },
    });
    const result = await cli([
      'suite',
      'push',
      file,
      '--app',
      'fieldservice',
      '--feature',
      'installation-compliance',
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(requests[0]?.body ?? '')).toEqual(suite);
    expect(result.stdout).toContain(
      'recorded installation-compliance job.beforeComplete suite revision 1 (1 cases)',
    );
    expect(result.stdout).toContain(`digest ${SUITE_DIGEST}`);

    answers.set('GET /apps/fieldservice/features/installation-compliance/suites', {
      status: 200,
      body: {
        suites: [{ hook: 'job.beforeComplete', revision: 1, digest: SUITE_DIGEST, cases: 1 }],
      },
    });
    const listed = await cli([
      'suite',
      'list',
      '--app',
      'fieldservice',
      '--feature',
      'installation-compliance',
    ]);
    expect(listed.stdout).toBe(`job.beforeComplete revision 1 ${SUITE_DIGEST} (1 cases)`);
  });

  it('refuses a missing or non-JSON file before calling the API', async () => {
    const file = join(home, 'suite.json');
    writeFileSync(file, 'not json');
    const result = await cli([
      'suite',
      'push',
      file,
      '--app',
      'fieldservice',
      '--feature',
      'installation-compliance',
    ]);
    expect([
      result.code,
      result.stderr.split('\n').find((line) => line.startsWith('error')),
    ]).toEqual([1, `error[EF0001]: the suite ${file} is not JSON`]);
    expect(requests).toHaveLength(0);
  });
});

describe('evidence show', () => {
  it('prints each suite run and why the artifact cannot be approved', async () => {
    answers.set(`GET /builds/${BUILD_ID}/evidence`, { status: 200, body: BUILD_REPORT });
    const result = await cli(['evidence', 'show', BUILD_ID]);
    expect(result.code).toBe(0);
    expect(result.stdout.split('\n')).toEqual([
      `build ${BUILD_ID} artifact ${ARTIFACT}`,
      `  job.beforeComplete suite revision 2: failed (19 of 20) evidence ${EVIDENCE}`,
      '  approval: failed — The provider suite for job.beforeComplete (revision 2) failed on artifact …',
    ]);
  });
});

describe('approvals with --evidence', () => {
  it('publication approve sends the reviewed evidence and prints a refusal verbatim', async () => {
    answers.set(`POST ${ENV_PATH}/publication-requests/${REQUEST_ID}/approve`, {
      status: 409,
      body: { code: 'evidence_wrong_artifact', message: 'Evidence x was recorded for artifact y.' },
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
      '--evidence',
      EVIDENCE,
    ]);
    expect(JSON.parse(requests[0]?.body ?? '')).toEqual({
      artifactDigest: ARTIFACT,
      bindingDigest: BINDING,
      evidence: [EVIDENCE],
    });
    // The first line is the deprecation note (eachform reviews replaces publication).
    expect([result.code, result.stderr.split('\n')[1]]).toEqual([
      1,
      'error[EF0001]: refused: Evidence x was recorded for artifact y. (evidence_wrong_artifact)',
    ]);
  });

  it('release approve adds evidence to the approval body only when given', async () => {
    answers.set(`GET /builds/${BUILD_ID}`, {
      status: 200,
      body: {
        id: BUILD_ID,
        state: 'succeeded',
        attempts: 1,
        artifactDigest: ARTIFACT,
        report: null,
      },
    });
    answers.set(`POST /builds/${BUILD_ID}/approve`, {
      status: 409,
      body: { code: 'evidence_missing', message: 'No provider suite covers job.beforeComplete.' },
    });
    const result = await cli([
      'release',
      'approve',
      BUILD_ID,
      '--digest',
      ARTIFACT,
      '--evidence',
      EVIDENCE,
    ]);
    expect([
      result.code,
      result.stderr.split('\n').find((line) => line.startsWith('error')),
    ]).toEqual([
      1,
      'error[EF0001]: refused: No provider suite covers job.beforeComplete. (evidence_missing)',
    ]);
    const approval = requests.find((request) => request.method === 'POST');
    expect(JSON.parse(approval?.body ?? '')).toEqual({
      artifactDigest: ARTIFACT,
      evidence: [EVIDENCE],
    });
  });

  it('checks evidence digests locally', async () => {
    const bad = await cli([
      'release',
      'approve',
      BUILD_ID,
      '--digest',
      ARTIFACT,
      '--evidence',
      'nope',
    ]);
    expect([bad.code, requests.length]).toEqual([2, 0]);
    const twice = await cli([
      'release',
      'approve',
      BUILD_ID,
      '--digest',
      ARTIFACT,
      '--evidence',
      EVIDENCE,
      '--evidence',
      EVIDENCE,
    ]);
    expect([twice.code, twice.stderr.split('\n').find((line) => line.startsWith('error'))]).toEqual(
      [2, 'error[EF0002]: --evidence repeats a digest'],
    );
  });
});

describe('guard-rollout report', () => {
  it('sends the rollout state the operator reached', async () => {
    answers.set(`POST ${ENV_PATH}/guard-rollouts`, { status: 201, body: { id: 1 } });
    const result = await cli([
      'guard-rollout',
      'report',
      ...APP_ENV,
      '--tenant',
      'tenant-a',
      '--hook',
      'job.beforeComplete',
      '--state',
      'blocked',
      '--generation',
      '7',
      '--guard',
      `installation-compliance=${ARTIFACT}`,
      '--message',
      'activation of generation 7 refused: b has not attested readiness',
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(requests[0]?.body ?? '')).toEqual({
      tenant: 'tenant-a',
      hook: 'job.beforeComplete',
      state: 'blocked',
      generation: 7,
      guards: [{ feature: 'installation-compliance', artifact: ARTIFACT }],
      message: 'activation of generation 7 refused: b has not attested readiness',
    });
    expect(result.stdout).toBe(
      'reported tenant-a job.beforeComplete: blocked at generation 7 to fieldservice/development',
    );
  });

  it('refuses unknown states and malformed guards before calling the API', async () => {
    const base = [
      'guard-rollout',
      'report',
      ...APP_ENV,
      '--tenant',
      'tenant-a',
      '--hook',
      'job.beforeComplete',
      '--generation',
      '1',
    ];
    expect(
      (await cli([...base, '--state', 'done'])).stderr
        .split('\n')
        .find((line) => line.startsWith('error')),
    ).toBe('error[EF0002]: --state must be one of staging, open, blocked, suspended');
    expect((await cli([...base, '--state', 'open', '--guard', 'x'])).code).toBe(2);
    expect(requests).toHaveLength(0);
  });
});

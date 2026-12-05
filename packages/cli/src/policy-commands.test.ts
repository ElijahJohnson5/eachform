// `eachform policy …`, `eachform reviews …` and `contracts push --catalog` (ADR-0027) against a
// fake management API.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { canonicalize, digestJson } from '@eachform/protocol';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { run } from './cli.ts';

const TOKEN = 'efm_u_' + 'T'.repeat(44);
const ENV_PATH = '/apps/fieldservice/environments/development';
const REQUEST_ID = '0193a5b0-7e1c-7cc2-8b1a-6f0e5d4c3b2b';
const ARTIFACT = `sha256:${'a'.repeat(64)}`;
const BINDING = `sha256:${'b'.repeat(64)}`;
const OTHER = `sha256:${'c'.repeat(64)}`;
const fixtures = new URL('../../../protocol/fixtures/', import.meta.url);
/** A JSON object fixture. */
function fixture(path: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(new URL(path, fixtures), 'utf8'));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${path} is not an object`);
  }
  return Object.fromEntries(Object.entries(value));
}

/** The reference contract bundle, for the CLI's app and environment. */
function contract(): Record<string, unknown> {
  return {
    ...fixture('valid/contract-bundle/empty-sections.json'),
    appId: 'fieldservice',
    environment: 'development',
  };
}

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
  home = mkdtempSync(join(tmpdir(), 'eachform-policy-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function cli(argv: readonly string[], confirm?: (question: string) => Promise<boolean>) {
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
    ...(confirm === undefined ? {} : { confirm }),
  });
  return { code, stdout: out.join('\n'), stderr: err.join('\n') };
}

const APP_ENV = ['--app', 'fieldservice', '--env', 'development'];

function file(name: string, value: unknown): string {
  const path = join(home, name);
  writeFileSync(path, JSON.stringify(value, null, 2));
  return path;
}

describe('policy', () => {
  it('shows the current revision with its rules and floors', async () => {
    const policy = fixture('valid/publish-policy/recommended.json');
    answers.set(`GET ${ENV_PATH}/publish-policy`, {
      status: 200,
      body: { revision: 3, digest: OTHER, systemActor: `policy:${OTHER}`, policy },
    });
    const result = await cli(['policy', 'show', ...APP_ENV]);
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toContain('revision 3');
    expect(result.stdout).toContain(`policy:${OTHER}`);
    expect(result.stdout).toContain('presentation  permit');
    expect(result.stdout).toContain('"schema.breaking":"deny"');
  });

  it('sets a checked document as canonical bytes, and refuses a loosened floor locally', async () => {
    const policy = fixture('valid/publish-policy/recommended.json');
    answers.set(`PUT ${ENV_PATH}/publish-policy`, {
      status: 201,
      body: { revision: 2, preset: 'recommended', digest: OTHER },
    });
    const set = await cli(['policy', 'set', file('policy.json', policy), ...APP_ENV]);
    expect(set).toMatchObject({ code: 0 });
    expect(set.stdout).toContain('revision 2 (recommended)');
    expect(requests[0]?.body).toBe(canonicalize(policy));

    requests.length = 0;
    const loosened = structuredClone(policy);
    const floors: unknown = loosened['floors'];
    if (typeof floors === 'object' && floors !== null) Reflect.set(floors, 'guard', 'permit');
    const refused = await cli(['policy', 'set', file('loose.json', loosened), ...APP_ENV]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('not a valid publish policy');
    expect(requests).toHaveLength(0);
  });

  it('stores a built-in preset as served', async () => {
    const open = fixture('valid/publish-policy/open-stricter-guard-floor.json');
    answers.set(`GET ${ENV_PATH}/publish-policy/presets`, { status: 200, body: { open } });
    answers.set(`PUT ${ENV_PATH}/publish-policy`, {
      status: 200,
      body: { revision: 4, preset: 'open', digest: OTHER },
    });
    const result = await cli(['policy', 'preset', 'open', ...APP_ENV]);
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toContain('unchanged: revision 4');
    expect(requests.map((request) => request.method)).toEqual(['GET', 'PUT']);
    expect(requests[1]?.body).toBe(canonicalize(open));
    const unknown = await cli(['policy', 'preset', 'lenient', ...APP_ENV]);
    expect(unknown.code).toBe(2);
  });

  it('summarizes a simulation and the decisions it would change', async () => {
    answers.set(`POST ${ENV_PATH}/publish-policy/simulate`, {
      status: 200,
      body: {
        considered: 50,
        permit: 41,
        review: 7,
        deny: 2,
        withoutFacts: 1,
        changed: 1,
        decisions: [
          { tenant: 'tenant-a', feature: 'notes', recorded: 'review', simulated: 'permit' },
          { tenant: 'tenant-b', feature: 'notes', recorded: 'deny', simulated: 'deny' },
        ],
      },
    });
    const draft = file('draft.json', fixture('valid/publish-policy/review-everything.json'));
    const result = await cli(['policy', 'simulate', draft, ...APP_ENV]);
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toContain(
      'Under this draft policy, the last 50 requests would have been: 41 permitted, 7 review, 2 denied.',
    );
    expect(result.stdout).toContain('tenant-a notes: review -> permit');
    expect(result.stdout).not.toContain('tenant-b');
  });
});

const REVIEW = {
  id: REQUEST_ID,
  kind: 'publish',
  state: 'awaiting_approval',
  tenant: 'tenant-a',
  feature: 'installation-compliance',
  version: '1.1.0',
  origin: 'offer',
  artifactDigest: ARTIFACT,
  bindingDigest: BINDING,
  binding: { grants: { permissions: ['jobs.read'] } },
  decision: {
    outcome: 'review',
    reasons: [{ message: 'Uses jobs.recordInspection: needs your provider’s review.' }],
  },
};

describe('reviews', () => {
  beforeEach(() => {
    answers.set(`GET ${ENV_PATH}/reviews/${REQUEST_ID}`, { status: 200, body: REVIEW });
    answers.set(`POST ${ENV_PATH}/reviews/${REQUEST_ID}/approve`, {
      status: 200,
      body: { ...REVIEW, state: 'approved' },
    });
    answers.set(`POST ${ENV_PATH}/reviews/${REQUEST_ID}/refuse`, {
      status: 200,
      body: { ...REVIEW, state: 'refused' },
    });
  });

  it('lists what waits, with the policy’s reason', async () => {
    answers.set(`GET ${ENV_PATH}/reviews`, { status: 200, body: { reviews: [REVIEW] } });
    const results = [
      await cli(['reviews', ...APP_ENV]),
      await cli(['reviews', 'list', ...APP_ENV]),
    ];
    for (const result of results) {
      expect(result).toMatchObject({ code: 0 });
      expect(result.stdout).toContain(`${REQUEST_ID}  publish  tenant-a`);
      expect(result.stdout).toContain('Uses jobs.recordInspection');
    }
  });

  it('shows what an approval binds and pins exactly that', async () => {
    const result = await cli(['reviews', 'approve', REQUEST_ID, ...APP_ENV, '--yes']);
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toContain(`artifact ${ARTIFACT}`);
    expect(result.stdout).toContain('why review: Uses jobs.recordInspection');
    expect(result.stdout).toContain('approved installation-compliance 1.1.0 for tenant-a');
    expect(JSON.parse(requests[1]?.body ?? '')).toEqual({
      artifactDigest: ARTIFACT,
      bindingDigest: BINDING,
    });
  });

  it('asks first, and decides nothing without a yes', async () => {
    const questions: string[] = [];
    const declined = await cli(['reviews', 'approve', REQUEST_ID, ...APP_ENV], async (question) => {
      questions.push(question);
      return false;
    });
    expect(declined.code).toBe(1);
    expect(questions).toEqual(['Approve this publish for tenant-a?']);
    const scripted = await cli(['reviews', 'approve', REQUEST_ID, ...APP_ENV]);
    expect(scripted.code).toBe(2);
    expect(scripted.stderr).toContain('pass --yes');
    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(0);
    const accepted = await cli(['reviews', 'approve', REQUEST_ID, ...APP_ENV], async () => true);
    expect(accepted.code).toBe(0);
  });

  it('still accepts --digest and --binding, and prints a refusal with its code', async () => {
    answers.set(`POST ${ENV_PATH}/reviews/${REQUEST_ID}/approve`, {
      status: 409,
      body: { code: 'binding_mismatch', message: 'The digests do not match this request.' },
    });
    const args = ['--yes', '--digest', OTHER, '--binding', OTHER];
    const result = await cli(['reviews', 'approve', REQUEST_ID, ...APP_ENV, ...args]);
    expect(JSON.parse(requests[1]?.body ?? '')).toEqual({
      artifactDigest: OTHER,
      bindingDigest: OTHER,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      'refused: The digests do not match this request. (binding_mismatch)',
    );
  });

  it('refuses with a reason', async () => {
    const missing = await cli(['reviews', 'refuse', REQUEST_ID, ...APP_ENV, '--yes']);
    expect(missing.code).toBe(2);
    const result = await cli([
      'reviews',
      'refuse',
      REQUEST_ID,
      ...APP_ENV,
      '--yes',
      '--reason',
      'Not yet.',
    ]);
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toContain('refused the request from tenant-a');
    expect(JSON.parse(requests.at(-1)?.body ?? '')).toEqual({ reason: 'Not yet.' });
  });

  it('keeps publication approve as a deprecated alias', async () => {
    answers.set(`POST ${ENV_PATH}/publication-requests/${REQUEST_ID}/approve`, {
      status: 200,
      body: { ...REVIEW, state: 'approved' },
    });
    const args = ['--digest', ARTIFACT, '--binding', BINDING];
    const result = await cli(['publication', 'approve', REQUEST_ID, ...APP_ENV, ...args]);
    expect(result).toMatchObject({ code: 0 });
    expect(result.stderr).toContain(
      'eachform publication approve is deprecated; use eachform reviews approve',
    );
  });
});

describe('contracts push --catalog', () => {
  it('registers the catalog derived from the pushed contract', async () => {
    const bundle = contract();
    const contractDigest = digestJson(bundle);
    const catalog = {
      ...fixture('valid/capability-catalog/fieldservice.json'),
      contract: contractDigest,
    };
    answers.set(`POST ${ENV_PATH}/contracts`, {
      status: 201,
      body: { id: REQUEST_ID, digest: contractDigest },
    });
    answers.set(`POST ${ENV_PATH}/catalogs`, {
      status: 201,
      body: { digest: digestJson(catalog) },
    });
    const args = ['--catalog', file('catalog.json', catalog)];
    const result = await cli([
      'contracts',
      'push',
      file('contract.json', bundle),
      ...APP_ENV,
      ...args,
    ]);
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toContain(`registered capability catalog ${digestJson(catalog)}`);
    expect(requests.map((request) => request.path)).toEqual([
      `${ENV_PATH}/contracts`,
      `${ENV_PATH}/catalogs`,
    ]);
    expect(requests[1]?.body).toBe(canonicalize(catalog));
  });

  it('refuses a catalog of another app or contract', async () => {
    const bundle = contract();
    const elsewhere = {
      ...fixture('valid/capability-catalog/fieldservice.json'),
      appId: 'billing',
    };
    const args = ['--catalog', file('catalog.json', elsewhere)];
    const result = await cli([
      'contracts',
      'push',
      file('contract.json', bundle),
      ...APP_ENV,
      ...args,
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('is for app billing');
    expect(requests).toHaveLength(0);

    answers.set(`POST ${ENV_PATH}/contracts`, {
      status: 200,
      body: { id: REQUEST_ID, digest: digestJson(bundle) },
    });
    const stale = fixture('valid/capability-catalog/fieldservice.json');
    const again = ['--catalog', file('stale.json', stale)];
    const mismatch = await cli([
      'contracts',
      'push',
      file('contract.json', bundle),
      ...APP_ENV,
      ...again,
    ]);
    expect(mismatch.code).toBe(1);
    expect(mismatch.stderr).toContain('was derived from contract');
    expect(requests.map((request) => request.path)).toEqual([`${ENV_PATH}/contracts`]);
  });
});

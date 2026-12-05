// Steps of the M3 slice 4 suite: the eachform CLI (provider side), the app's operator CLI
// (`guard-rollout`) and batch command with the fleet, runtime health, and the app database rows
// the barrier writes.
import { createHash } from 'node:crypto';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';

import { getPool } from '../../../../apps/reference-field-service/src/server/db/client.ts';
import { capture, REPO, SUITES, type RunResult } from '../managed/stack.ts';
import { stack } from './stack.ts';

export const FEATURE = 'installation-compliance';
export const EXAMPLE = `${REPO}examples/features/${FEATURE}`;
const APP_DIR = `${REPO}apps/reference-field-service`;
export const APP_ENV = ['--app', 'fieldservice', '--env', 'development'];
export const GRANTS = [
  '--grant',
  'jobs.read',
  '--grant',
  'inspections.write',
  '--collection',
  'inspections',
];
/** The photo message of each revision (R2 is R1 with a visible text change). */
export const PHOTOS = {
  r1: '3 verified photos required, 0 provided',
  r2: 'v2: 3 verified photos required, 0 provided',
} as const;

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `check` until it returns a value (not undefined); generous "not hung" ceiling. */
export async function eventually<T>(
  what: string,
  check: () => Promise<T | undefined>,
  timeoutMs = 240_000,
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
    await sleep(500);
  }
  const why = last instanceof Error ? `: ${last.message}` : '';
  throw new Error(`timed out waiting for ${what}${why}`);
}

type JsonObject = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export const prop = (value: unknown, key: string): unknown =>
  isObject(value) ? value[key] : undefined;

/** Runs the `eachform` CLI and parses its `--json` output. */
export async function eachform(
  as: 'engineer' | 'publisher',
  ...args: string[]
): Promise<JsonObject> {
  const result = await stack().managed.cli(as, args);
  if (result.code !== 0) {
    throw new Error(
      `eachform ${args.join(' ')} exited ${result.code}:\n${result.stderr}${result.stdout}`,
    );
  }
  const parsed: unknown = JSON.parse(result.stdout);
  if (!isObject(parsed)) throw new Error(`eachform ${args.join(' ')} printed ${result.stdout}`);
  return parsed;
}

/** Pushes and builds (real isolated build), approves the digest; returns the artifact digest. */
export async function buildAndApprove(dir: string): Promise<string> {
  // The provider's behavioural suite (ADR-0026); pushing the same suite again changes nothing.
  await eachform(
    'publisher',
    'suite',
    'push',
    SUITES[5000],
    '--app',
    'fieldservice',
    '--feature',
    FEATURE,
  );
  const draft = await eachform('engineer', 'feature', 'push', dir, '--app', 'fieldservice');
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
  if (build['state'] !== 'succeeded') throw new Error(`build ${JSON.stringify(build)}`);
  const digest = String(build['artifactDigest']);
  await eachform(
    'publisher',
    'release',
    'approve',
    String(build['id']),
    '--digest',
    digest,
    '--trust-root',
    `${REPO}target/dev-keys/trust-root.json`,
  );
  return digest;
}

/** R2: the example as 1.2.0 with a visible change to the guard's photo message. */
export function variantR2(dir: string): string {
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
  edit(
    'hooks/before-complete.ts',
    'message: `${REQUIRED_PHOTOS} verified',
    'message: `v2: ${REQUIRED_PHOTOS} verified',
  );
  return dir;
}

/**
 * The app's settings for its operator CLI and batch command: database, runtime and fleet, and the
 * Studio broker when the suite connected one, so committed rollout steps report themselves to
 * the Console like the app's own would.
 */
function appEnv(): NodeJS.ProcessEnv {
  const s = stack();
  const key = s.managed.config.runtimeKey;
  const broker = new Set([
    'EACHFORM_STUDIO_URL',
    'EACHFORM_STUDIO_BROKER_TOKEN',
    'EACHFORM_STUDIO_CA_FILE',
  ]);
  return {
    PATH: process.env['PATH'] ?? '',
    DATABASE_URL: s.managed.config.appDatabaseUrl,
    EACHFORM_RUNTIME_URL: s.runtimeAUrl,
    EACHFORM_RUNTIME_KEY_ID: key.id,
    EACHFORM_RUNTIME_SECRET: key.secret,
    EACHFORM_GUARD_FLEET: s.fleet,
    ...Object.fromEntries(Object.entries(s.appSettings).filter(([name]) => broker.has(name))),
  };
}

/** The app's operator CLI: `guard-rollout <command> --tenant tenant-a ...`. */
export function rollout(command: string, ...args: string[]): Promise<RunResult> {
  return capture(
    process.execPath,
    [
      '--conditions=react-server',
      '--conditions=@eachform/source',
      'src/scripts/guard-rollout.ts',
      command,
      '--tenant',
      'tenant-a',
      '--operator',
      'e2e',
      ...args,
    ],
    appEnv(),
    APP_DIR,
  );
}

/** The app's batch command (`complete-jobs`), with the fleet configured like the app. */
export function batch(...args: string[]): Promise<RunResult> {
  return capture(
    process.execPath,
    [
      '--conditions=react-server',
      '--conditions=@eachform/source',
      'src/scripts/complete-jobs.ts',
      ...args,
    ],
    appEnv(),
    APP_DIR,
  );
}

/** A runtime's health: state and generation. */
export async function health(url: string): Promise<{ state: unknown; generation: unknown }> {
  const response = await fetch(`${url}/v1/health`, { signal: AbortSignal.timeout(5000) });
  const body: unknown = await response.json();
  return { state: prop(body, 'state'), generation: prop(body, 'generation') };
}

/** Waits until the runtime at `url` serves `atLeast` or higher, active; returns it. */
export function served(url: string, atLeast: number): Promise<number> {
  return eventually(`${url} generation >= ${atLeast}`, async () => {
    const h = await health(url);
    return h.state === 'active' && typeof h.generation === 'number' && h.generation >= atLeast
      ? h.generation
      : undefined;
  });
}

/** The member that evaluates a job (as the app's memberFor over the fleet [a, b]). */
export function memberFor(jobId: string): 'a' | 'b' {
  return createHash('sha256').update(jobId).digest().readUInt32BE(0) % 2 === 0 ? 'a' : 'b';
}

/** `count` fresh job ids that the app routes to `member`. */
export function jobsOn(member: 'a' | 'b', prefix: string, count: number): string[] {
  const ids: string[] = [];
  for (let n = 1; ids.length < count; n += 1) {
    const id = `${prefix}_${n}`;
    if (memberFor(id) === member) ids.push(id);
  }
  return ids;
}

export interface ReceiptRow {
  readonly jobId: string;
  readonly member: string;
  readonly instance: string;
  readonly boot: string;
  readonly generation: number;
  readonly guardSet: string;
  readonly traceId: string;
  readonly receipt: string;
}

/** The receipts the barrier recorded, oldest first. */
export async function receipts(): Promise<ReceiptRow[]> {
  const result = await getPool().query<ReceiptRow>(
    `SELECT job_id AS "jobId", member, instance, boot, generation::int AS generation,
            guard_set AS "guardSet", trace_id AS "traceId", receipt
     FROM guard_completion_receipts ORDER BY created_at, job_id`,
  );
  return result.rows;
}

/** Tenant A's enforcement row (state, floor, guard set, message), or undefined. */
export async function enforcement(): Promise<
  { state: string; generation: number; guardSet: string | null; message: string | null } | undefined
> {
  const result = await getPool().query<{
    state: string;
    generation: number;
    guardSet: string | null;
    message: string | null;
  }>(
    `SELECT state, generation::int AS generation, guard_set AS "guardSet", message
     FROM guard_enforcement WHERE tenant_id = 'org_acme' AND hook = 'job.beforeComplete'`,
  );
  return result.rows[0];
}

/** The claims of a stored token (its body; the MAC is the app's to check). */
export function claimsOf(token: string): JsonObject {
  const [, body = ''] = token.split('.');
  const claims: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  if (!isObject(claims)) throw new Error('not an attestation');
  return claims;
}

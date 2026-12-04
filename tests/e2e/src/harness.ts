// Helpers for the exit-gate tests. Host data is set up through the app's own seed and login code
// or, for records the app has no endpoint for (verified photos, an extra job), directly in its
// database: they are ordinary host records, never written by feature code.
import { afterAll, beforeEach, inject } from 'vitest';

import {
  login,
  SESSION_COOKIE,
} from '../../../apps/reference-field-service/src/server/auth/sessions.ts';
import {
  closeDb,
  getDb,
  getPool,
} from '../../../apps/reference-field-service/src/server/db/client.ts';
import { DEMO_PASSWORD } from '../../../apps/reference-field-service/src/server/db/seed-data.ts';
import { seed } from '../../../apps/reference-field-service/src/server/db/seed.ts';
import type { E2eEnv } from './env.ts';
import { capture, composeArgs, type RunResult } from './processes.ts';

export {
  JOBS,
  TENANTS,
  USERS,
} from '../../../apps/reference-field-service/src/server/db/seed-data.ts';

export const e2e = (): E2eEnv => inject('e2e');

/** Reseeds the demo data before each test; closes the pool after the file. */
export function useFreshData(): void {
  process.env['DATABASE_URL'] = e2e().databaseUrl;
  beforeEach(async () => {
    // The app may still be finishing a request from the previous test (e.g. re-rendering a page
    // after a server action), and seed's TRUNCATE can deadlock with it: retry.
    for (let attempt = 1; ; attempt += 1) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- retry loop
        await seed(getDb());
        return;
      } catch (error) {
        const code = error instanceof Error && error.cause instanceof Error ? error.cause : error;
        const deadlock =
          typeof code === 'object' && code !== null && 'code' in code && code.code === '40P01';
        if (!deadlock || attempt === 3) throw error;
      }
    }
  });
  afterAll(async () => {
    await closeDb();
  });
}

/** A session cookie for a seeded user, created by the app's own login code. */
export async function sessionCookie(email: string): Promise<string> {
  const result = await login(getDb(), email, DEMO_PASSWORD);
  if (result === null) throw new Error(`cannot log in ${email}`);
  return `${SESSION_COOKIE}=${result.sessionToken}`;
}

export interface CallOptions {
  readonly base?: string;
  readonly token?: string;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
}

/** One HTTP request to an app instance; returns the status and the parsed JSON body. */
export async function call(
  method: string,
  path: string,
  options: CallOptions = {},
): Promise<{ status: number; body: unknown; text: string }> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token !== undefined) headers['authorization'] = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['content-type'] ??= 'application/json';
  const response = await fetch(`${options.base ?? e2e().app}${path}`, {
    method,
    headers,
    ...(options.body === undefined
      ? {}
      : { body: typeof options.body === 'string' ? options.body : JSON.stringify(options.body) }),
    redirect: 'manual',
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, body, text };
}

/** `POST /api/jobs/{id}/complete` with an API token. */
export function completeViaRest(jobId: string, token: string, base?: string) {
  return call('POST', `/api/jobs/${jobId}/complete`, { token, ...(base ? { base } : {}) });
}

/**
 * A browser-shaped slot request: session cookie, CSRF header, same origin. An override with an
 * empty value removes that header.
 */
export function slotRequest(
  cookie: string,
  body: unknown,
  overrides: { base?: string; headers?: Record<string, string> } = {},
) {
  const base = overrides.base ?? e2e().app;
  const headers = Object.entries({
    cookie,
    origin: base,
    'sec-fetch-site': 'same-origin',
    'x-eachform-request': '1',
    ...overrides.headers,
  }).filter(([, value]) => value !== '');
  return call('POST', '/api/eachform/slots', { base, body, headers: Object.fromEntries(headers) });
}

/** A browser-shaped submit request (`submit-request`), with the same defaults as slotRequest. */
export function submitRequest(
  cookie: string,
  body: unknown,
  overrides: { base?: string; headers?: Record<string, string> } = {},
) {
  const base = overrides.base ?? e2e().app;
  const headers = Object.entries({
    cookie,
    origin: base,
    'sec-fetch-site': 'same-origin',
    'x-eachform-request': '1',
    ...overrides.headers,
  }).filter(([, value]) => value !== '');
  return call('POST', '/api/eachform/submit', { base, body, headers: Object.fromEntries(headers) });
}

/** A stored feature record, from its storage key (`eachform/v1/<app>/<env>/<tenant>/...`). */
export interface StoredRecord {
  readonly tenant: string;
  readonly feature: string;
  readonly collection: string;
  readonly id: string;
  readonly version: number;
}

/** Every feature record in the app's feature storage (eachform.feature_storage), in key order. */
export async function storedRecords(): Promise<StoredRecord[]> {
  const result = await getPool().query<{ key: string; version: string }>(
    "SELECT key, version FROM eachform.feature_storage WHERE key LIKE 'eachform/v1/%/r/%' ORDER BY key",
  );
  return result.rows.map(({ key, version }) => {
    const [, , , , tenant = '', feature = '', collection = '', , id = ''] = key.split('/');
    return { tenant, feature, collection, id, version: Number(version) };
  });
}

/** The app's action audit log (host table), oldest first. */
export async function actionAudit(): Promise<
  {
    tenant: string;
    actorId: string;
    action: string;
    outcome: string;
    code: string | null;
    idempotencyKey: string;
    trigger: unknown;
  }[]
> {
  const result = await getPool().query(
    `SELECT tenant_external_id AS tenant, actor_id AS "actorId", action, outcome, code,
            idempotency_key AS "idempotencyKey", trigger
     FROM action_audit_events ORDER BY id`,
  );
  return result.rows;
}

/** Who completed the job's inspection checklist (host record), or null. */
export async function checklistBy(jobId: string): Promise<string | null> {
  const result = await getPool().query<{ completed_by: string }>(
    'SELECT completed_by FROM job_checklists WHERE job_id = $1',
    [jobId],
  );
  return result.rows[0]?.completed_by ?? null;
}

/** Runs the app's batch command with the given runtime settings. */
export function completeViaBatch(
  args: readonly string[],
  runtime: { url?: string; secret?: string } = {},
): Promise<RunResult> {
  const env = e2e();
  return capture(
    process.execPath,
    [
      '--conditions=react-server',
      '--conditions=@eachform/source',
      'src/scripts/complete-jobs.ts',
      ...args,
    ],
    {
      PATH: process.env['PATH'] ?? '',
      DATABASE_URL: env.databaseUrl,
      EACHFORM_RUNTIME_URL: runtime.url ?? env.runtimeUrl,
      EACHFORM_RUNTIME_KEY_ID: env.runtimeKey.id,
      EACHFORM_RUNTIME_SECRET: runtime.secret ?? env.runtimeKey.secret,
    },
    new URL('../../../apps/reference-field-service/', import.meta.url).pathname,
  );
}

/** Adds `count` photos a supervisor verified to a job (host evidence). */
export async function addVerifiedPhotos(
  jobId: string,
  tenantId: string,
  count: number,
  verifierId: string,
): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    const id = `pho_e2e_${jobId}_${i}`;
    // oxlint-disable-next-line no-await-in-loop -- a handful of rows
    await getPool().query(
      `INSERT INTO job_photos (id, tenant_id, job_id, storage_key, caption, uploaded_by, verified,
                               verified_by, verified_at)
       SELECT $1, $2, $3, $4, 'E2E photo', $5, true, $5, now()`,
      [id, tenantId, jobId, `synthetic/e2e/${id}.jpg`, verifierId],
    );
  }
}

/** Records the job's inspection checklist as completed by `userId` (host evidence). */
export async function addChecklist(jobId: string, tenantId: string, userId: string): Promise<void> {
  await getPool().query(
    'INSERT INTO job_checklists (job_id, tenant_id, completed_by) VALUES ($1, $2, $3)',
    [jobId, tenantId, userId],
  );
}

/** Inserts an in-progress job like an existing one but with another id and value. */
export async function cloneJob(fromId: string, id: string, valueCents: number): Promise<void> {
  await getPool().query(
    `INSERT INTO jobs (id, tenant_id, title, kind, value_cents, status, customer_name, site_address,
                       scheduled_for, assigned_technician_id)
     SELECT $1, tenant_id, title, kind, $2, 'in_progress', customer_name, site_address,
            scheduled_for, assigned_technician_id
     FROM jobs WHERE id = $3`,
    [id, valueCents, fromId],
  );
}

export async function jobStatus(jobId: string): Promise<string> {
  const result = await getPool().query<{ status: string }>(
    'SELECT status FROM jobs WHERE id = $1',
    [jobId],
  );
  return result.rows[0]?.status ?? 'missing';
}

let runtimePaused = false;

/** Freezes the runtime (it accepts connections but never answers), or thaws it. */
export async function setRuntimePaused(paused: boolean): Promise<void> {
  if (paused === runtimePaused) return;
  runtimePaused = paused;
  const control = e2e().runtimeControl;
  if (control.kind === 'process') {
    process.kill(control.pid, paused ? 'SIGSTOP' : 'SIGCONT');
    return;
  }
  const result = await capture(
    'docker',
    [...composeArgs, paused ? 'pause' : 'unpause', 'runtime'],
    {
      ...process.env,
      ...control.env,
      EACHFORM_RUNTIME_CONFIG_DIR: '../target/refapp-runtime',
    },
  );
  if (result.code !== 0) throw new Error(result.stderr);
}

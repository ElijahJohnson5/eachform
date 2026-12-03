import { describe, expect, it } from 'vitest';

import { POST as completeJobRoute } from '../../../app/api/jobs/[id]/complete/route.ts';
import { GET as getJobRoute } from '../../../app/api/jobs/[id]/route.ts';
import { GET as listJobsRoute } from '../../../app/api/jobs/route.ts';
import { readJob, useSeededDatabase } from '../../test/db.ts';
import { login, SESSION_COOKIE } from '../auth/sessions.ts';
import { getDb } from '../db/client.ts';
import { DEMO_PASSWORD, JOBS, REVOKED_API_TOKEN, USERS } from '../db/seed-data.ts';

useSeededDatabase();

const BASE = 'http://fieldops.localhost:3000';

function request(
  method: 'GET' | 'POST',
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Request {
  return new Request(`${BASE}${path}`, {
    method,
    headers: { host: 'fieldops.localhost:3000', ...headers },
    ...(body === undefined ? {} : { body }),
  });
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function complete(jobId: string, headers: Record<string, string>, body?: string) {
  return completeJobRoute(
    request('POST', `/api/jobs/${jobId}/complete`, headers, body),
    params(jobId),
  );
}

const repeat = <T>(n: number, value: T): T[] => Array.from({ length: n }, () => value);

async function summarize(res: Response): Promise<{ status: number; body: unknown }> {
  return { status: res.status, body: await res.json() };
}

async function sessionCookie(email: string): Promise<string> {
  const result = await login(getDb(), email, DEMO_PASSWORD);
  if (result === null) throw new Error(`login failed for ${email}`);
  return `${SESSION_COOKIE}=${result.sessionToken}`;
}

describe('POST /api/jobs/{id}/complete', () => {
  it('completes a job for a bearer token of the assigned technician', async () => {
    const res = await complete(JOBS.acmeCommercialHigh.id, bearer(USERS.acmeTech1.apiToken));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      job: {
        id: JOBS.acmeCommercialHigh.id,
        status: 'completed',
        completedBy: USERS.acmeTech1.id,
        valueCents: 750_000,
        kind: 'commercial',
      },
    });
    expect((await readJob(JOBS.acmeCommercialHigh.id)).status).toBe('completed');
  });

  it('requires authentication', async () => {
    const res = await complete(JOBS.acmeCommercialHigh.id, {});
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthenticated' });
  });

  it('rejects unknown, malformed and revoked tokens without falling back to the cookie', async () => {
    const cookie = await sessionCookie(USERS.acmeAdmin.email);
    const results = await Promise.all(
      [
        'Bearer fst_not_a_real_token',
        `Bearer ${REVOKED_API_TOKEN}`,
        'Bearer',
        `Basic ${btoa('admin@acme.test:field-service-demo')}`,
      ].map((authorization) =>
        complete(JOBS.acmeCommercialHigh.id, { authorization, cookie, origin: BASE }).then(
          summarize,
        ),
      ),
    );
    expect(results).toEqual(repeat(4, { status: 401, body: { error: 'invalid_token' } }));
    expect((await readJob(JOBS.acmeCommercialHigh.id)).status).toBe('in_progress');
  });

  it('returns 404 for another technician’s job', async () => {
    const res = await complete(JOBS.acmeCommercialHigh.id, bearer(USERS.acmeTech2.apiToken));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'job_not_found' });
  });

  it('returns 404 across organizations, for every role', async () => {
    const results = await Promise.all(
      [USERS.birchAdmin, USERS.birchSupervisor, USERS.birchTech1].map((user) =>
        complete(JOBS.acmeCommercialHigh.id, bearer(user.apiToken)).then(summarize),
      ),
    );
    expect(results).toEqual(repeat(3, { status: 404, body: { error: 'job_not_found' } }));
    expect((await readJob(JOBS.acmeCommercialHigh.id)).status).toBe('in_progress');
  });

  it('ignores tenant and actor fields in the request body', async () => {
    const body = JSON.stringify({
      tenantId: USERS.acmeAdmin.tenantId,
      tenant: 'tenant-a',
      userId: USERS.acmeAdmin.id,
      role: 'admin',
    });
    const res = await complete(
      JOBS.acmeCommercialHigh.id,
      { ...bearer(USERS.birchTech1.apiToken), 'content-type': 'application/json' },
      body,
    );
    expect(res.status).toBe(404);
    expect((await readJob(JOBS.acmeCommercialHigh.id)).status).toBe('in_progress');
  });

  it('returns 409 for a job that is already completed', async () => {
    const res = await complete(JOBS.acmeCompleted.id, bearer(USERS.acmeSupervisor.apiToken));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'job_already_completed' });
  });

  it('accepts a same-origin request authenticated by the session cookie', async () => {
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    const res = await complete(JOBS.acmeCommercialLow.id, { cookie, origin: BASE });
    expect(res.status).toBe(200);
    expect((await readJob(JOBS.acmeCommercialLow.id)).completedBy).toBe(USERS.acmeSupervisor.id);
  });

  it('rejects cookie-authenticated requests from another origin or without an origin (CSRF)', async () => {
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    const results = await Promise.all(
      [
        { cookie, origin: 'https://evil.example' },
        { cookie, 'sec-fetch-site': 'cross-site' },
        { cookie },
      ].map((headers) => complete(JOBS.acmeCommercialLow.id, headers).then(summarize)),
    );
    expect(results).toEqual(repeat(3, { status: 403, body: { error: 'cross_origin_request' } }));
    expect((await readJob(JOBS.acmeCommercialLow.id)).status).toBe('scheduled');
  });

  it('rejects an unknown session cookie', async () => {
    const res = await complete(JOBS.acmeCommercialLow.id, {
      cookie: `${SESSION_COOKIE}=forged`,
      origin: BASE,
    });
    expect(res.status).toBe(401);
  });
});

async function list(token: string): Promise<unknown> {
  const res = await listJobsRoute(request('GET', '/api/jobs', bearer(token)));
  expect(res.status).toBe(200);
  return res.json();
}

describe('GET /api/jobs', () => {
  type SeedJob = (typeof JOBS)[keyof typeof JOBS];

  /** The list response expected for these jobs, in the API's order (scheduled date). */
  function listOf(jobs: SeedJob[]) {
    return {
      jobs: jobs
        .toSorted((a, b) => a.scheduledFor.localeCompare(b.scheduledFor))
        .map((j) => expect.objectContaining({ id: j.id, valueCents: j.valueCents })),
    };
  }

  it('lists only the technician’s assigned jobs', async () => {
    expect(await list(USERS.acmeTech1.apiToken)).toEqual(
      listOf([JOBS.acmeCommercialHigh, JOBS.acmeCommercialAtThreshold, JOBS.acmeStandardHigh]),
    );
  });

  it('lists every job of the organization for supervisors and admins, and nothing else', async () => {
    const all = Object.values(JOBS);
    const acmeJobs = listOf(all.filter((j) => j.tenantId === USERS.acmeAdmin.tenantId));
    expect(await list(USERS.acmeSupervisor.apiToken)).toEqual(acmeJobs);
    expect(await list(USERS.acmeAdmin.apiToken)).toEqual(acmeJobs);
    expect(await list(USERS.birchAdmin.apiToken)).toEqual(
      listOf(all.filter((j) => j.tenantId === USERS.birchAdmin.tenantId)),
    );
  });

  it('works with a session cookie and no Origin (safe method)', async () => {
    const cookie = await sessionCookie(USERS.acmeTech2.email);
    const res = await listJobsRoute(request('GET', '/api/jobs', { cookie }));
    expect(res.status).toBe(200);
  });

  it('requires authentication', async () => {
    const res = await listJobsRoute(request('GET', '/api/jobs'));
    expect(res.status).toBe(401);
  });
});

describe('GET /api/jobs/{id}', () => {
  it('returns the job with its photo references', async () => {
    const res = await getJobRoute(
      request(
        'GET',
        `/api/jobs/${JOBS.acmeCommercialHigh.id}`,
        bearer(USERS.acmeSupervisor.apiToken),
      ),
      params(JOBS.acmeCommercialHigh.id),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      job: {
        id: JOBS.acmeCommercialHigh.id,
        photos: [
          { id: 'pho_acme_high_1', verified: true, verifiedBy: USERS.acmeSupervisor.id },
          { id: 'pho_acme_high_2', verified: true, verifiedBy: USERS.acmeSupervisor.id },
          {
            id: 'pho_acme_high_3',
            verified: false,
            verifiedBy: null,
            uploadedBy: USERS.acmeTech1.id,
          },
        ],
      },
    });
  });

  it('returns 404 across organizations and for unassigned technicians', async () => {
    const results = await Promise.all(
      [USERS.birchAdmin.apiToken, USERS.acmeTech2.apiToken].map((token) =>
        getJobRoute(
          request('GET', `/api/jobs/${JOBS.acmeCommercialHigh.id}`, bearer(token)),
          params(JOBS.acmeCommercialHigh.id),
        ).then(summarize),
      ),
    );
    expect(results).toEqual(repeat(2, { status: 404, body: { error: 'job_not_found' } }));
  });
});

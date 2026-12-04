// Exit-gate tests 3 (slot part), 4 and 6 through the app's same-origin slot route, which asks
// the real runtime for panels and resolves jobs.get with the app's own access rules.
import { describe, expect, it } from 'vitest';

import { call, e2e, JOBS, sessionCookie, slotRequest, USERS, useFreshData } from './harness.ts';

useFreshData();

const SLOT = 'job.details.sidebar';
const HIGH = JOBS.acmeCommercialHigh;
const sidebar = (jobId: string) => ({ slot: SLOT, slotContext: { jobId } });

describe('exit gate 4: tenant A sees the inspection panel with host data', () => {
  it('returns the panel with the jobs.get output for a job the user can see', async () => {
    const response = await slotRequest(
      await sessionCookie(USERS.acmeTech1.email),
      sidebar(HIGH.id),
    );
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      panels: [
        {
          feature: 'installation-compliance',
          panelId: 'inspection-panel',
          diagnosticId: expect.stringMatching(/^[0-9a-f]{32}$/),
          tree: expect.objectContaining({ protocol: 1 }),
          data: {
            job: {
              id: HIGH.id,
              kind: 'commercial',
              valueCents: 750_000,
              status: 'in_progress',
              photoCount: 3,
              verifiedPhotoCount: 2,
              checklistComplete: false,
              supervisorApproved: false,
            },
            // The inspection checklist's record (feature storage): none saved yet.
            inspection: null,
          },
        },
      ],
    });
  });

  it('reflects new host evidence records', async () => {
    await call('POST', `/api/jobs/${HIGH.id}/checklist`, { token: USERS.acmeTech1.apiToken });
    await call('POST', `/api/jobs/${HIGH.id}/approval`, { token: USERS.acmeSupervisor.apiToken });
    const response = await slotRequest(
      await sessionCookie(USERS.acmeSupervisor.email),
      sidebar(HIGH.id),
    );
    expect(response.body).toMatchObject({
      panels: [{ data: { job: { checklistComplete: true, supervisorApproved: true } } }],
    });
  });
});

describe('exit gate 3: tenant B gets no panel', () => {
  it('returns no panels for a tenant without installations', async () => {
    const response = await slotRequest(
      await sessionCookie(USERS.birchTech1.email),
      sidebar(JOBS.birchCommercialHigh.id),
    );
    expect(response).toMatchObject({ status: 200, body: { panels: [] } });
  });
});

describe('exit gate 4/6: slot context is a hint, never authorization', () => {
  it("doesn't leak a job the user can't see: other technician, other tenant, unknown id", async () => {
    const cases: [string, string][] = [
      [USERS.acmeTech2.email, HIGH.id], // same tenant, not assigned
      [USERS.acmeTech1.email, JOBS.birchCommercialHigh.id], // tenant B's job from tenant A
      [USERS.acmeAdmin.email, JOBS.birchStandard.id],
      [USERS.acmeAdmin.email, 'job_does_not_exist'],
      [USERS.birchTech1.email, HIGH.id], // tenant B user asking for tenant A's job
    ];
    for (const [email, jobId] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- sequential on purpose
      const response = await slotRequest(await sessionCookie(email), sidebar(jobId));
      expect(response).toMatchObject({ status: 200, body: { panels: [] } });
      expect(response.text).not.toContain('valueCents');
    }
  });

  it('rejects tenant or actor fields in the body instead of using them', async () => {
    const cookie = await sessionCookie(USERS.birchTech1.email);
    const withTenant = await slotRequest(cookie, { ...sidebar(HIGH.id), tenantId: 'tenant-a' });
    expect(withTenant).toMatchObject({ status: 400, body: { error: 'bad_request' } });
    const inContext = await slotRequest(cookie, {
      slot: SLOT,
      slotContext: { jobId: HIGH.id, tenantId: 'tenant-a', actor: { id: USERS.acmeAdmin.id } },
    });
    expect(inContext).toMatchObject({ status: 400, body: { error: 'bad_request' } });
  });
});

describe('exit gate 6: the browser route is same-origin only', () => {
  it('requires the CSRF header, a same-origin request and a session', async () => {
    const cookie = await sessionCookie(USERS.acmeTech1.email);
    const body = sidebar(HIGH.id);
    const noHeader = await slotRequest(cookie, body, { headers: { 'x-adaptive-request': '' } });
    expect(noHeader.status).toBe(403);
    const crossOrigin = await slotRequest(cookie, body, {
      headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    });
    expect(crossOrigin.status).toBe(403);
    const crossSite = await slotRequest(cookie, body, {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(crossSite.status).toBe(403);
    const anonymous = await slotRequest('', body);
    expect(anonymous).toMatchObject({ status: 401, body: { error: 'unauthenticated' } });
  });

  it('answers only POST and never exposes runtime details', async () => {
    const get = await call('GET', '/api/eachform/slots');
    expect(get.status).toBe(405);
    const response = await slotRequest(
      await sessionCookie(USERS.acmeTech1.email),
      sidebar(HIGH.id),
    );
    const { runtimeUrl, runtimeKey } = e2e();
    expect(response.text).not.toContain(new URL(runtimeUrl).host);
    expect(response.text).not.toContain(runtimeKey.secret);
    expect(response.text).not.toContain(runtimeKey.id);
  });
});

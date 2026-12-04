// M3 slice 2 managed scenarios: who may not resolve. A technician (the page's audience and the
// access class's `transition` role both exclude them) and a supervisor of another organization
// (which has the same feature installed) are refused with nothing changed and no note. The
// completed-job rules of the ordinary `update` operation and of Equipment Management are unchanged
// by the new `transition` rule: editing the issue, or the job's equipment, stays refused.
import { describe, expect, it } from 'vitest';

import { call, JOBS, sessionCookie, storedRecords, USERS } from '../harness.ts';
import {
  browserHeaders,
  changeStatus,
  completeJob,
  evidence,
  issueAt,
  logIssue,
  notesOf,
  pageRequest,
  resolveIssue,
} from '../issue-resolution.ts';
import { stack } from './stack.ts';

const EQUIPMENT = 'equipment-management';

/** A submit of Equipment Management's pages. */
function equipmentSubmit(
  cookie: string,
  body: {
    slug: string;
    pageContext: Record<string, string>;
    formId: string;
    values: Record<string, unknown>;
    expectedVersion?: number;
  },
) {
  const base = stack().appUrl;
  return call('POST', '/api/eachform/page-submit', {
    base,
    body: {
      surface: 'custom.page',
      feature: EQUIPMENT,
      pageId: body.slug,
      idempotencyKey: crypto.randomUUID().replaceAll('-', ''),
      ...body,
    },
    headers: browserHeaders(base, cookie),
  });
}

const EQUIPMENT_VALUES = { name: 'Ladder', serial: 'LD-7', status: 'ok', notes: '' };

export function registerRefusals(): void {
  it('refuses a technician and another organization’s supervisor: nothing changes, no note', async () => {
    const job = JOBS.acmeStandardHigh;
    const base = stack().appUrl;
    const supervisor = await sessionCookie(USERS.acmeSupervisor.email);
    const issue = await logIssue(base, supervisor, job.id, 'Gate left open');
    await completeJob(job.id);
    const before = await storedRecords();

    const technician = await sessionCookie(USERS.acmeTech1.email);
    const byTechnician = await resolveIssue(base, technician, issue.id, 'x', issue.version);
    evidence('technician resolves', byTechnician.body);
    const birch = await sessionCookie(USERS.birchSupervisor.email);
    const byOtherOrg = await resolveIssue(base, birch, issue.id, 'x', issue.version);
    evidence('tenant-b supervisor resolves', byOtherOrg.body);
    // Both get the uniform not-found of a page they cannot have (not a hint that it exists).
    const unknown = await pageRequest(base, technician, 'no-such-page', {});
    expect(byTechnician.status).toBe(404);
    expect(byOtherOrg.status).toBe(404);
    expect(await pageRequest(base, technician, 'issue-status', { recordId: issue.id })).toEqual(
      unknown,
    );
    expect((await pageRequest(base, birch, 'issue-status', { recordId: issue.id })).status).toBe(
      404,
    );

    expect(await storedRecords()).toEqual(before);
    expect((await issueAt(base, supervisor, issue.id))?.body['status']).toBe('open');
    expect(await notesOf(job.id)).toEqual([]);
  });

  describe('the completed-job rules of update and of equipment are unchanged', () => {
    it('refuses editing the issue and the job’s equipment once the job is completed', async () => {
      const job = JOBS.acmeStandardUnassigned;
      const base = stack().appUrl;
      const cookie = await sessionCookie(USERS.acmeSupervisor.email);
      const issue = await logIssue(base, cookie, job.id, 'Wrong panel colour');
      const added = await equipmentSubmit(cookie, {
        slug: 'job-equipment',
        pageContext: { jobId: job.id },
        formId: 'add',
        values: EQUIPMENT_VALUES,
      });
      expect(added.status).toBe(200);
      const item = (await storedRecords()).find((r) => r.feature === EQUIPMENT);
      if (!item) throw new Error('no equipment record');
      await completeJob(job.id);

      const update = await changeStatus(base, cookie, issue.id, 'resolved', issue.version);
      evidence('update an issue on a completed job', update.body);
      expect(update).toMatchObject({ status: 403, body: { code: 'forbidden' } });
      const edit = await equipmentSubmit(cookie, {
        slug: 'equipment-edit',
        pageContext: { recordId: item.id },
        formId: 'item',
        values: { ...EQUIPMENT_VALUES, status: 'out_of_service' },
        expectedVersion: item.version,
      });
      evidence('edit equipment on a completed job', edit.body);
      expect(edit).toMatchObject({ status: 403, body: { code: 'forbidden' } });
      const create = await equipmentSubmit(cookie, {
        slug: 'job-equipment',
        pageContext: { jobId: job.id },
        formId: 'add',
        values: { ...EQUIPMENT_VALUES, serial: 'LD-8' },
      });
      expect(create).toMatchObject({ status: 403, body: { code: 'forbidden' } });
      expect((await issueAt(base, cookie, issue.id))?.body['status']).toBe('open');
      expect((await storedRecords()).find((r) => r.id === item.id)?.version).toBe(item.version);
    });
  });
}

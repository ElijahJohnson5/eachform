// M3 slice 2 managed scenarios: invalid transitions. The plan's transition moves `status` from
// `open` or `in_progress` to `resolved`, compare-and-set on the version the page read, and
// nothing else: an issue already resolved (by the action, or by the ordinary edit while the job
// was open) is refused; so is a stale version, and a submit that tries to change another field.
// Each refusal changes nothing and writes no note.
import { describe, expect, it } from 'vitest';

import { JOBS, sessionCookie, storedRecords, USERS } from '../harness.ts';
import {
  changeStatus,
  completeJob,
  evidence,
  issueAt,
  issueSubmit,
  logIssue,
  notesOf,
  resolveIssue,
} from '../issue-resolution.ts';
import { stack } from './stack.ts';

export function registerTransitions(): void {
  describe('invalid transitions are refused, with nothing changed and no note', () => {
    it('refuses a disallowed from-state, an already resolved issue, a stale version and other fields', async () => {
      const job = JOBS.acmeCommercialLow;
      const base = stack().appUrl;
      const cookie = await sessionCookie(USERS.acmeSupervisor.email);
      const viaEdit = await logIssue(base, cookie, job.id, 'Resolved by the edit form');
      const viaAction = await logIssue(base, cookie, job.id, 'Resolved by the action');
      // While the job is open, the ordinary edit may resolve an issue (`update`).
      expect(
        (await changeStatus(base, cookie, viaEdit.id, 'resolved', viaEdit.version)).status,
      ).toBe(200);
      await completeJob(job.id);

      // From-state `resolved` is not among the plan's `from`.
      const disallowed = await resolveIssue(base, cookie, viaEdit.id, 'x', viaEdit.version + 1);
      evidence('resolve from a disallowed state', disallowed.body);
      expect(disallowed).toMatchObject({ status: 409, body: { code: 'transition_not_allowed' } });

      // A submit that sends another field than the form's own input is refused whole.
      const otherField = await issueSubmit(base, cookie, {
        slug: 'issue-status',
        pageContext: { recordId: viaAction.id },
        formId: 'resolve',
        values: { note: 'x', severity: 'low' },
        expectedVersion: viaAction.version,
      });
      evidence('resolve with another field', otherField.body);
      expect(otherField).toMatchObject({ status: 422, body: { code: 'invalid_values' } });

      // Resolved once; then again (already resolved), and with the version it had before.
      const done = await resolveIssue(base, cookie, viaAction.id, 'Done', viaAction.version);
      expect(done.status).toBe(200);
      const before = await storedRecords();
      const again = await resolveIssue(base, cookie, viaAction.id, 'Again', viaAction.version + 1);
      evidence('resolve an already resolved issue', again.body);
      expect(again).toMatchObject({ status: 409, body: { code: 'transition_not_allowed' } });
      const stale = await resolveIssue(base, cookie, viaAction.id, 'Stale', viaAction.version);
      evidence('resolve with a stale version', stale.body);
      expect(stale).toMatchObject({
        status: 409,
        body: { code: 'version_conflict', current: { version: viaAction.version + 1 } },
      });

      expect(await storedRecords()).toEqual(before);
      expect((await issueAt(base, cookie, viaEdit.id))?.version).toBe(viaEdit.version + 1);
      expect((await issueAt(base, cookie, viaAction.id))?.body).toMatchObject({
        summary: 'Resolved by the action',
        severity: 'medium',
        status: 'resolved',
      });
      expect((await notesOf(job.id)).map((note) => note.body)).toEqual(['Done']);
    });
  });
}

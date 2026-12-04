// M3 slice 2 managed scenarios: partial failure, retry and an unknown outcome. Failures are
// injected in the app's own database, never through a host test hook:
//
// - a temporary `CHECK (false) NOT VALID` constraint on `job_notes` makes the note's insert fail:
//   the first attempt is `partial` (issue resolved, no note); once the constraint is gone, a
//   retry of the same attempt (same idempotency key, values and version) resumes it: the note is
//   written once and the transition is not run again;
// - a held `EXCLUSIVE` lock on `job_notes` keeps the insert waiting past the action's deadline:
//   the outcome is `unresolved` (the note may yet be written, and is once the lock goes); a retry
//   never runs the note again and stays unresolved.
import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { getPool } from '../../../../apps/reference-field-service/src/server/db/client.ts';
import { actionAudit, JOBS, sessionCookie, storedRecords, USERS } from '../harness.ts';
import {
  completeJob,
  evidence,
  issueAt,
  logIssue,
  notesOf,
  resolveIssue,
} from '../issue-resolution.ts';
import { eventually, prop, stack } from './stack.ts';

const BLOCK = 'e2e_job_notes_blocked';

export function registerRetries(): void {
  describe('partial failure and retries', () => {
    it('reports a partial execution, then a retry of it writes the note once without a second transition', async () => {
      const job = JOBS.acmeCommercialAtThreshold;
      const base = stack().appUrl;
      const cookie = await sessionCookie(USERS.acmeSupervisor.email);
      const issue = await logIssue(base, cookie, job.id, 'Billed the wrong site');
      await completeJob(job.id);
      const key = randomBytes(16).toString('hex');
      const note = 'Re-billed to the right site';

      await getPool().query(
        `ALTER TABLE job_notes ADD CONSTRAINT ${BLOCK} CHECK (false) NOT VALID`,
      );
      let first;
      try {
        first = await resolveIssue(base, cookie, issue.id, note, issue.version, key);
      } finally {
        await getPool().query(`ALTER TABLE job_notes DROP CONSTRAINT ${BLOCK}`);
      }
      process.stdout.write(`M3 slice 2 partial: ${first.status} ${first.text}\n`);
      expect(first).toMatchObject({
        status: 500,
        body: {
          code: 'sequence_incomplete',
          outcome: 'partial',
          steps: [
            { id: 'resolve', kind: 'transition', state: 'succeeded' },
            { id: 'note', kind: 'action', state: 'failed', code: 'action_failed' },
          ],
        },
      });
      expect(await issueAt(base, cookie, issue.id)).toMatchObject({
        version: issue.version + 1,
        body: { status: 'resolved' },
      });
      expect(await notesOf(job.id)).toEqual([]);

      const retry = await resolveIssue(base, cookie, issue.id, note, issue.version, key);
      process.stdout.write(`M3 slice 2 retry: ${retry.status} ${retry.text}\n`);
      expect(retry.status).toBe(200);
      // Exactly: a step that succeeded on the retry carries no code of the earlier failure.
      expect(prop(retry.body, 'steps')).toEqual([
        { id: 'resolve', kind: 'transition', state: 'succeeded' },
        { id: 'note', kind: 'action', state: 'succeeded' },
      ]);
      // One transition (version moved once), exactly one note, by the supervisor.
      expect((await issueAt(base, cookie, issue.id))?.version).toBe(issue.version + 1);
      expect(await notesOf(job.id)).toEqual([
        expect.objectContaining({ body: note, authorId: USERS.acmeSupervisor.id }),
      ]);
      // The same attempt once more (a lost answer): the same success, nothing runs again.
      const replay = await resolveIssue(base, cookie, issue.id, note, issue.version, key);
      expect(replay.status).toBe(200);
      expect(await notesOf(job.id)).toHaveLength(1);
      const audits = (await actionAudit()).filter(
        (event) =>
          event.action === 'jobs.addInternalNote' && event.actorId === USERS.acmeSupervisor.id,
      );
      evidence('note audit after partial and retry', audits.slice(-2));
      expect(audits.slice(-2).map((event) => event.outcome)).toEqual(['failed', 'succeeded']);
    });

    it('reports an unknown outcome as unresolved, and a retry never writes a second note', async () => {
      const job = JOBS.acmeCompleted;
      const base = stack().appUrl;
      const cookie = await sessionCookie(USERS.acmeSupervisor.email);
      // The seeded completed job takes no new issues; this one is logged while it is reopened.
      await getPool().query(
        "UPDATE jobs SET status = 'in_progress', completed_at = NULL WHERE id = $1",
        [job.id],
      );
      const issue = await logIssue(base, cookie, job.id, 'Missing invoice copy');
      await completeJob(job.id);
      const key = randomBytes(16).toString('hex');
      const note = 'Sent a copy';

      const lock = await getPool().connect();
      let first;
      try {
        await lock.query('BEGIN');
        await lock.query('LOCK TABLE job_notes IN EXCLUSIVE MODE');
        first = await resolveIssue(base, cookie, issue.id, note, issue.version, key);
      } finally {
        await lock.query('COMMIT');
        lock.release();
      }
      process.stdout.write(`M3 slice 2 unresolved: ${first.status} ${first.text}\n`);
      expect(first).toMatchObject({
        status: 500,
        body: {
          code: 'sequence_incomplete',
          outcome: 'unresolved',
          steps: [
            { id: 'resolve', state: 'succeeded' },
            { id: 'note', state: 'unknown', code: 'action_timeout' },
          ],
        },
      });
      // The insert that waited on the lock commits after the deadline: the note exists, and the
      // sequence still does not claim success.
      await eventually('the late note', async () =>
        (await notesOf(job.id)).length === 1 ? true : undefined,
      );
      const before = await storedRecords();
      const retry = await resolveIssue(base, cookie, issue.id, note, issue.version, key);
      process.stdout.write(`M3 slice 2 unresolved retry: ${retry.status} ${retry.text}\n`);
      expect(retry).toMatchObject({ status: 500, body: { outcome: 'unresolved' } });
      expect(await notesOf(job.id)).toHaveLength(1);
      expect(await storedRecords()).toEqual(before);
    });
  });
}

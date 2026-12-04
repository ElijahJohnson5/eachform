import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { actorFor, useSeededDatabase } from '../../test/db.ts';
import { getDb } from '../db/client.ts';
import { jobNotes } from '../db/schema.ts';
import { JOBS, USERS } from '../db/seed-data.ts';
import { JobNotFoundError } from './errors.ts';
import { addInternalNote, canAddInternalNote } from './notes.ts';

useSeededDatabase();

const DONE = JOBS.acmeCompleted;
const KEY = '0123456789abcdef0123456789abcdef';

const notesOf = (jobId: string) => getDb().select().from(jobNotes).where(eq(jobNotes.jobId, jobId));

describe('internal notes', () => {
  it('lets a supervisor note on a completed job, once per request key', async () => {
    const supervisor = await actorFor(USERS.acmeSupervisor);
    expect(await canAddInternalNote(supervisor, DONE.id)).toBe(true);
    const first = await addInternalNote(supervisor, DONE.id, 'Refunded the visit', KEY);
    expect(first).toMatchObject({ jobId: DONE.id, authorId: USERS.acmeSupervisor.id });
    const again = await addInternalNote(supervisor, DONE.id, 'Refunded the visit', KEY);
    expect(again).toEqual(first);
    expect(await notesOf(DONE.id)).toHaveLength(1);
  });

  it('refuses a job the actor cannot see, and a key used for another job', async () => {
    const otherOrg = await actorFor(USERS.birchSupervisor);
    expect(await canAddInternalNote(otherOrg, DONE.id)).toBe(false);
    await expect(addInternalNote(otherOrg, DONE.id, 'x', KEY)).rejects.toThrow(JobNotFoundError);

    const supervisor = await actorFor(USERS.acmeSupervisor);
    await addInternalNote(supervisor, DONE.id, 'x', KEY);
    await expect(addInternalNote(supervisor, JOBS.acmeCommercialHigh.id, 'x', KEY)).rejects.toThrow(
      JobNotFoundError,
    );
    expect(await notesOf(JOBS.acmeCommercialHigh.id)).toEqual([]);
  });
});

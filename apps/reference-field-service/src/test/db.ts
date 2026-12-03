// Helpers for `*.db.test.ts` files (run by `mise run refapp:test` against fieldservice_test).
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach } from 'vitest';

import { loadActor, type Actor } from '../server/auth/actor.ts';
import { closeDb, getDb } from '../server/db/client.ts';
import { jobs, type Job } from '../server/db/schema.ts';
import type { USERS } from '../server/db/seed-data.ts';
import { seed } from '../server/db/seed.ts';

type SeedUser = (typeof USERS)[keyof typeof USERS];

/** Reseeds before each test and closes the pool after the file. Call at the top of a test file. */
export function useSeededDatabase(): void {
  beforeEach(async () => {
    await seed(getDb());
  });
  afterAll(async () => {
    await closeDb();
  });
}

export async function actorFor(user: SeedUser): Promise<Actor> {
  const actor = await loadActor(getDb(), user.id, user.tenantId);
  if (actor === null) throw new Error(`seed user ${user.id} has no membership`);
  return actor;
}

export async function readJob(jobId: string): Promise<Job> {
  const [job] = await getDb().select().from(jobs).where(eq(jobs.id, jobId));
  if (job === undefined) throw new Error(`job ${jobId} missing`);
  return job;
}

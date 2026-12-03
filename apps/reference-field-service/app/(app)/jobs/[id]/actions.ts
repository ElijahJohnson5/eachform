'use server';

import { revalidatePath } from 'next/cache';

import { requireActor } from '../../../../src/server/auth/current-actor.ts';
import { completeJob } from '../../../../src/server/jobs/complete-job.ts';
import { JobNotFoundError, JobStateError } from '../../../../src/server/jobs/errors.ts';

export interface CompleteJobState {
  readonly error?: string;
}

/** "Complete job" button on the job page. The actor comes from the session, not the form. */
export async function completeJobAction(
  jobId: string,
  _previous: CompleteJobState,
): Promise<CompleteJobState> {
  const actor = await requireActor();
  try {
    await completeJob(actor, jobId);
  } catch (error) {
    if (error instanceof JobNotFoundError) return { error: 'This job no longer exists.' };
    if (error instanceof JobStateError) return { error: 'This job is already completed.' };
    throw error;
  }
  revalidatePath('/jobs');
  revalidatePath(`/jobs/${jobId}`);
  return {};
}

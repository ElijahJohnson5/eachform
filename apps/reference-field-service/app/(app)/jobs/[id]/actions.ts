'use server';

import { GuardDeniedError, GuardUnavailableError } from '@eachform/server';
import { revalidatePath } from 'next/cache';

import { requireActor } from '../../../../src/server/auth/current-actor.ts';
import { completeJob } from '../../../../src/server/jobs/complete-job.ts';
import {
  JobForbiddenError,
  JobNotFoundError,
  JobStateError,
  PhotoNotFoundError,
} from '../../../../src/server/jobs/errors.ts';
import {
  approveJob,
  markChecklistComplete,
  verifyPhoto,
} from '../../../../src/server/jobs/evidence.ts';

export interface CompleteJobState {
  readonly error?: string;
  /** Why a completion rule blocked the job, one message per reason. */
  readonly reasons?: readonly string[];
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
    if (error instanceof GuardDeniedError) {
      return {
        error: 'This job can’t be completed yet.',
        reasons: error.blockReasons.map((reason) => reason.message),
      };
    }
    if (error instanceof GuardUnavailableError) {
      return { error: `${error.detail} (reference ${error.traceId})` };
    }
    throw error;
  }
  revalidatePath('/jobs');
  revalidatePath(`/jobs/${jobId}`);
  return {};
}

export interface EvidenceActionState {
  readonly error?: string;
}

/** "Mark checklist complete" on the job page. */
export async function markChecklistCompleteAction(
  jobId: string,
  _previous: EvidenceActionState,
): Promise<EvidenceActionState> {
  const actor = await requireActor();
  try {
    await markChecklistComplete(actor, jobId);
  } catch (error) {
    if (error instanceof JobNotFoundError) return { error: 'This job no longer exists.' };
    if (error instanceof JobStateError) return { error: 'This job is already completed.' };
    throw error;
  }
  revalidatePath(`/jobs/${jobId}`);
  return {};
}

/** "Verify photo" on the job page (supervisors and admins; the service enforces it). */
export async function verifyPhotoAction(
  jobId: string,
  photoId: string,
  _previous: EvidenceActionState,
): Promise<EvidenceActionState> {
  const actor = await requireActor();
  try {
    await verifyPhoto(actor, jobId, photoId);
  } catch (error) {
    if (error instanceof JobNotFoundError) return { error: 'This job no longer exists.' };
    if (error instanceof PhotoNotFoundError) return { error: 'This photo no longer exists.' };
    if (error instanceof JobForbiddenError) {
      return { error: 'Only supervisors and admins can verify photos.' };
    }
    if (error instanceof JobStateError) return { error: 'This job is already completed.' };
    throw error;
  }
  revalidatePath(`/jobs/${jobId}`);
  return {};
}

/** "Approve job" on the job page (supervisors and admins; the service enforces it). */
export async function approveJobAction(
  jobId: string,
  _previous: EvidenceActionState,
): Promise<EvidenceActionState> {
  const actor = await requireActor();
  try {
    await approveJob(actor, jobId);
  } catch (error) {
    if (error instanceof JobNotFoundError) return { error: 'This job no longer exists.' };
    if (error instanceof JobForbiddenError) {
      return { error: 'Only supervisors and admins can approve jobs.' };
    }
    if (error instanceof JobStateError) return { error: 'This job is already completed.' };
    throw error;
  }
  revalidatePath(`/jobs/${jobId}`);
  return {};
}

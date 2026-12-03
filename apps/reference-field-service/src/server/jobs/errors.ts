import { GuardBlockedError } from '@adaptive/server';

/** The job does not exist, belongs to another organization, or is not visible to the actor. */
export class JobNotFoundError extends Error {
  readonly code = 'job_not_found';
  readonly jobId: string;
  constructor(jobId: string) {
    super(`job ${jobId} not found`);
    this.name = 'JobNotFoundError';
    this.jobId = jobId;
  }
}

/** The job's status does not allow the operation (e.g. it is already completed). */
export class JobStateError extends Error {
  readonly code = 'job_already_completed';
  readonly jobId: string;
  readonly status: string;
  constructor(jobId: string, status: string) {
    super(`job ${jobId} is already completed`);
    this.name = 'JobStateError';
    this.jobId = jobId;
    this.status = status;
  }
}

/** The actor's role doesn't allow the operation (e.g. a technician approving a job). */
export class JobForbiddenError extends Error {
  readonly code = 'approval_forbidden';
  readonly jobId: string;
  constructor(jobId: string) {
    super(`only supervisors and admins can approve job ${jobId}`);
    this.name = 'JobForbiddenError';
    this.jobId = jobId;
  }
}

/**
 * What a completion can fail with: the app's own errors, or an installed completion rule that
 * blocked it (`GuardBlockedError`: `completion_blocked` 422 / `completion_unavailable` 503).
 */
export type JobError = JobNotFoundError | JobStateError | GuardBlockedError;

export function isJobError(error: unknown): error is JobError {
  return (
    error instanceof JobNotFoundError ||
    error instanceof JobStateError ||
    error instanceof GuardBlockedError
  );
}

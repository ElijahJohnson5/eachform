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

/** Why an installed completion rule blocked a job (shown to the user). */
export interface CompletionBlockReason {
  /** Feature that blocked, e.g. `installation-compliance`. */
  readonly feature: string;
  /** Machine-readable code, e.g. `compliance.photos_missing`. */
  readonly code: string;
  readonly message: string;
}

/** A completion rule installed for the organization denied the completion. */
export class CompletionBlockedError extends Error {
  readonly code = 'completion_blocked';
  readonly jobId: string;
  readonly reasons: readonly CompletionBlockReason[];
  readonly traceId: string;
  constructor(jobId: string, reasons: readonly CompletionBlockReason[], traceId: string) {
    super(
      `job ${jobId} can't be completed yet: ${reasons.map((r) => r.message).join('; ') || 'blocked by a completion rule'}`,
    );
    this.name = 'CompletionBlockedError';
    this.jobId = jobId;
    this.reasons = reasons;
    this.traceId = traceId;
  }
}

/**
 * The completion rules couldn't be checked (rules runtime unreachable, misconfigured or failing),
 * so the completion was refused rather than allowed unchecked. Retrying later may succeed.
 */
export class CompletionUnavailableError extends Error {
  readonly code = 'completion_unavailable';
  readonly jobId: string;
  /** Why no decision exists, for logs and support (e.g. `runtime_unreachable`). */
  readonly kind: string;
  readonly traceId: string;
  constructor(jobId: string, kind: string, traceId: string) {
    super(`job ${jobId} can't be completed right now: completion rules are unavailable`);
    this.name = 'CompletionUnavailableError';
    this.jobId = jobId;
    this.kind = kind;
    this.traceId = traceId;
  }
}

export type JobError =
  | JobNotFoundError
  | JobStateError
  | CompletionBlockedError
  | CompletionUnavailableError;

export function isJobError(error: unknown): error is JobError {
  return (
    error instanceof JobNotFoundError ||
    error instanceof JobStateError ||
    error instanceof CompletionBlockedError ||
    error instanceof CompletionUnavailableError
  );
}

/**
 * `job.beforeComplete` v1.0.0 guard for the installation-compliance reference feature.
 *
 * Rule (tentative, see docs/plans/phase0-shared-contracts.md): a `commercial` job worth strictly
 * more than $5,000.00 (500000 cents) may complete only with at least 3 verified photos, a completed
 * checklist and an approving supervisor. The first failing requirement is reported.
 */
import { defineGuard, type GuardDefinition, type GuardResult } from '@adaptive/guest';

/** `job.beforeComplete` v1.0.0 input. Evidence fields are host-verified records. */
export interface BeforeCompleteInput {
  readonly job: {
    readonly id: string;
    readonly kind: 'commercial' | 'standard';
    readonly valueCents: number;
    readonly status: string;
  };
  readonly evidence: {
    readonly verifiedPhotoRefs: readonly { readonly id: string }[];
    readonly checklistComplete: boolean;
    readonly supervisorApproval: { readonly approved: boolean; readonly approverId: string } | null;
  };
}

/** Jobs above this value (in cents) need full compliance evidence. */
export const HIGH_VALUE_THRESHOLD_CENTS = 500_000;
/** Minimum number of verified photos for a high-value commercial job. */
export const REQUIRED_PHOTOS = 3;

/** The rule as a plain function, so it can be unit-tested outside the sandbox. */
export function checkBeforeComplete(input: BeforeCompleteInput): GuardResult {
  const { job, evidence } = input;
  if (job.kind !== 'commercial' || job.valueCents <= HIGH_VALUE_THRESHOLD_CENTS) {
    return { allowed: true };
  }
  if (evidence.verifiedPhotoRefs.length < REQUIRED_PHOTOS) {
    return {
      allowed: false,
      reasonCode: 'compliance.photos_missing',
      message: `${REQUIRED_PHOTOS} verified photos required, ${evidence.verifiedPhotoRefs.length} provided`,
    };
  }
  if (!evidence.checklistComplete) {
    return {
      allowed: false,
      reasonCode: 'compliance.checklist_incomplete',
      message: 'installation checklist must be complete',
    };
  }
  if (evidence.supervisorApproval?.approved !== true) {
    return {
      allowed: false,
      reasonCode: 'compliance.supervisor_approval_missing',
      message: 'supervisor approval required for commercial jobs over $5,000',
    };
  }
  return { allowed: true };
}

export const guard: GuardDefinition<BeforeCompleteInput> = defineGuard((envelope) =>
  checkBeforeComplete(envelope.input),
);

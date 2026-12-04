// What users are told when the completion barrier refuses (ADR-0021; no internal detail). A
// module of its own, without imports, so the e2e suite can assert the exact texts.

/** What users are told for each refusal (no internal detail). */
export const FENCE_DETAIL = {
  staging:
    "This organization's completion rules are being updated, so jobs can't be completed right now. Try again in a few minutes.",
  blocked:
    "An update to this organization's completion rules did not finish, so jobs can't be completed until an administrator resolves it.",
  suspended: 'Job completion is suspended for this organization by an administrator.',
  changed:
    'The completion rules changed while this job was being completed, so it was not completed. Try again.',
  unconfirmed:
    "The completion rules for this job couldn't be confirmed, so it was not completed. Try again later.",
} as const;

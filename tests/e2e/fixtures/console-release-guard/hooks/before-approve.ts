/**
 * `publication.approve` v1.0.0 guard of the DF-9 Console story (docs/dogfood/report.md). Eachform,
 * the provider of the Console, offers it to an organization as a template. A major release
 * (`x.0.0`) is refused until the release checklist is complete. The hook's input names the
 * application, environment, review, tenant, feature and version only, so the guard cannot see the
 * checklist itself (a gap the report records): it refuses every major release, and the
 * organization turns it off in Studio to let one through. Deny-only, like every guard.
 */
import { defineGuard, type GuardDefinition, type GuardResult } from '@eachform/guest';

/** `publication.approve` v1.0.0 input (the Console's contract). */
export interface BeforeApproveInput {
  readonly app: string;
  readonly environment: string;
  readonly review: string;
  readonly tenant: string;
  readonly feature: string;
  readonly version: string;
}

const MAJOR = /^[0-9]+\.0\.0$/;

export function checkBeforeApprove(input: BeforeApproveInput): GuardResult {
  if (!MAJOR.test(input.version)) return { allowed: true };
  return {
    allowed: false,
    reasonCode: 'release.checklist_incomplete',
    message: 'Complete the release checklist first.',
  };
}

export const guard: GuardDefinition<BeforeApproveInput> = defineGuard((envelope) =>
  checkBeforeApprove(envelope.input),
);

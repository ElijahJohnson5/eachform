/**
 * The build input of a saved Studio draft (ADR-0024). The engine re-checks the exact draft the
 * admin asked to build against the host's current catalog and contract, lowers it with the plan
 * builder (here, in the host: the control plane never compiles a plan) and packs the lowered
 * bundle as a `source-bundle`. Anything that moved since the draft was saved (a newer draft, a
 * changed installation, another catalog or contract, a base plan that no longer verifies) refuses
 * before anything is sent; the control plane repeats the draft, base, lineage and pin checks when
 * it queues the build.
 */

import type {
  AuthoringCandidateResponse,
  AuthoringConversation,
  StudioRefusal,
} from '@eachform/server/studio';

import { baseLabel, describeChange } from './base.ts';
import { featureLabel } from './feature-label.ts';
import type { PreviewFixtures } from './fixtures.ts';
import type { LoweredBundle } from './plan/lower.ts';
import { loweredSource } from './plan/lowered-bundle.ts';
import { capitalized } from './tenant-text.ts';
import type { TenantWords } from './tenant-text.ts';
import type { Evaluation } from './turn.ts';

export interface CandidateInput {
  readonly conversation: AuthoringConversation;
  readonly draftVersion: number;
  /** The engine's catalog and contract digests now. */
  readonly pins: { readonly catalog: string; readonly contract: string };
  /** Why the engine cannot use the conversation's base plan (`base.ts`), if it cannot. */
  readonly baseRefusal: StudioRefusal | undefined;
  readonly evaluate: (
    plan: Readonly<Record<string, unknown>>,
  ) => Evaluation & { lowered?: LoweredBundle };
  readonly fixtures: PreviewFixtures | undefined;
  /** A new feature (ADR-0033): no base, nothing installed to compare (the relay sends no base). */
  readonly blank?: boolean;
  /** The host's name in what the administrator reads. */
  readonly words: TenantWords;
}

const refuse = (code: string, message: string): AuthoringCandidateResponse => ({
  kind: 'refuse',
  refusal: { code, message } satisfies StudioRefusal,
});

/** The pinned build input of draft `draftVersion`, or why it cannot be built now. */
export function prepareCandidate(input: CandidateInput): AuthoringCandidateResponse {
  const { conversation, draftVersion, pins } = input;
  const host = capitalized(input.words.provider);
  const { base, installed, draft } = conversation;
  if (draft === null) return refuse('no_draft', 'This conversation has no draft to build yet.');
  if (draft.version !== draftVersion) {
    return refuse(
      'stale_draft',
      `The conversation's latest draft is draft ${draft.version}, not the one you asked to build. Nothing was built; review the latest draft and build it.`,
    );
  }
  if (input.baseRefusal && !input.blank) return { kind: 'refuse', refusal: input.baseRefusal };
  if (!input.blank && installed?.artifactDigest !== base.artifactDigest) {
    return refuse(
      'stale_base',
      `Your organization's installed ${featureLabel(conversation)} changed after this draft was written from revision ${baseLabel(base)}: ${describeChange(installed)}. Nothing was built; start a new conversation from the installed revision.`,
    );
  }
  if (conversation.pins.catalog !== pins.catalog || conversation.pins.contract !== pins.contract) {
    return refuse(
      'stale_catalog',
      `${host} changed what features can use since this draft was written. Nothing was built; start a new conversation to continue.`,
    );
  }
  if (!input.fixtures) {
    return refuse(
      'no_fixtures',
      `${host} has no sample data for ${featureLabel(conversation)}, so a build of it cannot be reviewed.`,
    );
  }
  const evaluation = input.evaluate(draft.plan);
  if (!evaluation.ok || !evaluation.lowered) {
    return refuse(
      'draft_invalid',
      'The saved draft no longer passes the checks of the current catalog. Nothing was built; ask Studio for the change again.',
    );
  }
  // The draft as saved, lowered as it was previewed: the same plan and the same manifest.
  if (
    evaluation.draft.planDigest !== draft.planDigest ||
    evaluation.lowered.manifestDigest !== draft.manifestDigest
  ) {
    return refuse(
      'draft_changed',
      'The saved draft no longer lowers to the preview you saw. Nothing was built; ask Studio for the change again.',
    );
  }
  const { bundle } = loweredSource(evaluation.lowered);
  return {
    kind: 'build',
    build: {
      draftVersion: draft.version,
      planDigest: draft.planDigest,
      manifestDigest: draft.manifestDigest,
      baseArtifactDigest: base.artifactDigest,
      catalogDigest: pins.catalog,
      contractDigest: pins.contract,
      source: JSON.parse(JSON.stringify(bundle)),
      fixtures: JSON.parse(JSON.stringify(input.fixtures)),
    },
  };
}

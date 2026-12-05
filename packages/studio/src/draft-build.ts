// What the Studio draft panel offers next for the current draft (ADR-0024): build it, wait for the
// build, review and request the tested build, or follow the request. Pure, for the client panel.

export interface DraftBuildState {
  readonly draftVersion: number;
  readonly state: 'building' | 'ready' | 'failed';
  readonly offer: string | null;
  readonly reason: string | null;
  readonly publication: { readonly state: string } | null;
}

export type DraftStep =
  | { readonly kind: 'build'; readonly again: boolean; readonly reason: string | null }
  | { readonly kind: 'building' }
  | { readonly kind: 'review'; readonly offer: string }
  | { readonly kind: 'requested'; readonly state: string };

/** Request states after which the same build may be reviewed and requested again. */
const ENDED = new Set(['refused', 'denied', 'stale', 'failed', 'replaced']);
/** Request states Studio follows until the provider, the runtime and (for a revision with guards,
 * ADR-0026) the app's guard rollout are done; `blocked` can still become active. */
export const FOLLOWED: ReadonlySet<string> = new Set([
  'awaiting_approval',
  'review',
  'in_review',
  'awaiting_review',
  'deploying',
  'blocked',
]);

/** The step for draft `draftVersion` given the conversation's builds (newest first). */
export function draftStep(draftVersion: number, builds: readonly DraftBuildState[]): DraftStep {
  const build = builds.find((candidate) => candidate.draftVersion === draftVersion);
  if (!build) return { kind: 'build', again: false, reason: null };
  if (build.state === 'failed') return { kind: 'build', again: true, reason: build.reason };
  if (build.state === 'building' || build.offer === null) return { kind: 'building' };
  if (build.publication === null || ENDED.has(build.publication.state)) {
    return { kind: 'review', offer: build.offer };
  }
  return { kind: 'requested', state: build.publication.state };
}

/** Whether the panel should keep reloading the conversation. */
export function following(step: DraftStep): boolean {
  return step.kind === 'building' || (step.kind === 'requested' && FOLLOWED.has(step.state));
}

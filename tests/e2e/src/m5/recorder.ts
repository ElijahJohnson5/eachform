// The §14 metrics of an M5′ run, derived only from recorded rows (run-data.ts):
//
// - first prompt: the feature's first Studio conversation was created (the admin pressed Start
//   with their first message; the model runs after);
// - usable preview: the first draft was saved (a draft is saved only when the checker accepts it,
//   and the preview renders from it);
// - live: the runtime acknowledged, as active, the first signed snapshot that installs the
//   feature for the tenant;
// - provider human actions: audit events by a person (Console, CLI token, operator) on the
//   feature's publication requests or installations. Approving a request the policy routed to
//   review is a review action; anything else on a tenant's own feature is a provider action on
//   an in-policy change (target 0);
// - host, policy or engine changes: frozen parts that changed (stack checks, and at report time),
//   policy revisions and contract or catalog changes after the freeze.
import type { FrozenPart } from './freeze.ts';
import type {
  DecisionRow,
  FeatureRow,
  HumanAuditRow,
  RequestRow,
  RunData,
  TurnRow,
} from './run-data.ts';

/** §14 targets. */
export const TARGETS = { previewSeconds: 60, liveSeconds: 15 * 60 } as const;

export interface PublicationOutcome {
  readonly request: string | null;
  readonly kind: string;
  readonly version: string | null;
  readonly outcome: 'permit' | 'review' | 'deny';
  readonly rules: readonly string[];
  /** Who decided: `policy`, or the provider user who approved or refused it. */
  readonly decidedBy: string;
  readonly state: string;
  readonly at: Date;
}

export interface FeatureMetrics {
  readonly feature: FeatureRow;
  readonly firstPromptAt: Date | undefined;
  readonly firstPreviewAt: Date | undefined;
  readonly liveAt: Date | undefined;
  readonly previewSeconds: number | undefined;
  readonly liveSeconds: number | undefined;
  readonly conversations: number;
  /** Messages the admin sent to Studio (model turns). */
  readonly adminTurns: number;
  /** Direct edits in the preview (no model call). */
  readonly directEdits: number;
  /** Questions Studio asked back. */
  readonly clarifications: number;
  /** Turns that ended without a draft (unsupported, invalid) or failed (stopped, lease, error). */
  readonly turnsWithoutDraft: number;
  /** What Studio said it could not do, with what the admin asked just before (in order). */
  readonly refusals: readonly {
    readonly asked: string;
    readonly said: string;
    readonly at: Date;
  }[];
  readonly failedTurns: number;
  readonly publications: readonly PublicationOutcome[];
  readonly reviewActions: readonly HumanAuditRow[];
  readonly inPolicyProviderActions: readonly HumanAuditRow[];
  /** Frozen parts changed between the freeze and this feature going live (or now). */
  readonly hostChanges: readonly FrozenPart[];
}

export interface RunMetrics {
  readonly features: readonly FeatureMetrics[];
  /** Person actions not tied to a tenant's own feature (e.g. the reshape fixture's install). */
  readonly providerSetupActions: readonly HumanAuditRow[];
  readonly policyChanges: RunData['policyRevisions'];
  readonly contractChanges: RunData['contractChanges'];
  readonly changedAtReport: readonly FrozenPart[];
}

const seconds = (from: Date | undefined, to: Date | undefined): number | undefined =>
  from === undefined || to === undefined
    ? undefined
    : Math.max(0, Math.round((to.getTime() - from.getTime()) / 100) / 10);

function earliest(dates: readonly Date[]): Date | undefined {
  let first: Date | undefined;
  for (const date of dates) if (first === undefined || date < first) first = date;
  return first;
}

/** When the runtime first ran `feature` for `tenant` (first active ack of an installing snapshot). */
export function liveAt(
  data: RunData,
  slug: string,
  tenant: string,
  after?: Date,
): Date | undefined {
  const installing = data.snapshots
    .filter((snapshot) =>
      snapshot.installations.some((i) => i.feature === slug && i.tenant === tenant),
    )
    .toSorted((a, b) => a.generation - b.generation)[0];
  if (installing === undefined) return undefined;
  return earliest(
    data.acks
      .filter(
        (ack) =>
          ack.state === 'active' &&
          ack.generation !== null &&
          ack.generation >= installing.generation &&
          (after === undefined || ack.createdAt >= after),
      )
      .map((ack) => ack.createdAt),
  );
}

function publicationsOf(
  featureId: string,
  requests: readonly RequestRow[],
  decisions: readonly DecisionRow[],
): PublicationOutcome[] {
  const mine = decisions.filter((decision) => decision.featureId === featureId);
  const byRequest = new Map(requests.map((request) => [request.id, request]));
  const outcomes: PublicationOutcome[] = [];
  // The policy's decision of each request (or a denial, which has no request).
  for (const decision of mine.filter((d) => d.actorKind === 'policy')) {
    const request = decision.requestId === null ? undefined : byRequest.get(decision.requestId);
    const human = mine.find((d) => d.actorKind === 'user' && d.requestId === decision.requestId);
    outcomes.push({
      request: decision.requestId,
      kind: decision.kind,
      version: request?.version ?? null,
      outcome: decision.outcome,
      rules: decision.rules,
      decidedBy:
        decision.outcome === 'review'
          ? human === undefined
            ? 'waiting for review'
            : `${human.outcome === 'deny' ? 'refused' : 'approved'} by ${human.decidedBy ?? 'a provider user'}`
          : 'policy',
      state: request?.state ?? (decision.outcome === 'deny' ? 'denied' : 'none'),
      at: decision.createdAt,
    });
  }
  return outcomes.toSorted((a, b) => a.at.getTime() - b.at.getTime());
}

function changesUpTo(data: RunData, until: Date | undefined): FrozenPart[] {
  const changed = new Set<FrozenPart>();
  for (const check of data.frozenChecks) {
    if (until === undefined || check.at <= until)
      for (const part of check.changed) changed.add(part);
  }
  if (until === undefined) for (const part of data.changedAtReport) changed.add(part);
  return [...changed];
}

function featureMetrics(data: RunData, feature: FeatureRow): FeatureMetrics {
  const conversations = data.conversations.filter((c) => c.featureId === feature.id);
  const ids = new Set(conversations.map((c) => c.id));
  const turns = data.turns.filter((t) => ids.has(t.conversationId));
  const authoring = data.authoringTurns.filter((t) => ids.has(t.conversationId));
  const firstPromptAt = earliest(conversations.map((c) => c.createdAt));
  const firstPreviewAt = earliest(
    data.drafts.filter((d) => ids.has(d.conversationId)).map((d) => d.createdAt),
  );
  const tenant = feature.ownerTenant ?? data.tenant;
  const live = liveAt(data, feature.slug, tenant, firstPromptAt);
  const publications = publicationsOf(feature.id, data.requests, data.decisions);
  const reviewed = new Set(
    publications.filter((p) => p.outcome === 'review' && p.request !== null).map((p) => p.request),
  );
  const subjects = new Set([
    ...data.requests.filter((r) => r.featureId === feature.id).map((r) => r.id),
    ...data.installations.filter((i) => i.featureId === feature.id).map((i) => i.id),
    feature.id,
  ]);
  const touching = data.humanAudit.filter((event) => subjects.has(event.subjectId));
  // A review decision and everything it did in the same request (approving the revision,
  // installing it) is one review action.
  const reviewTraces = new Set(
    data.humanAudit
      .filter((event) => reviewed.has(event.subjectId) && event.action.startsWith('publication.'))
      .map((event) => event.trace),
  );
  const isReview = (event: HumanAuditRow) => reviewTraces.has(event.trace);
  return {
    feature,
    firstPromptAt,
    firstPreviewAt,
    liveAt: live,
    previewSeconds: seconds(firstPromptAt, firstPreviewAt),
    liveSeconds: seconds(firstPromptAt, live),
    conversations: conversations.length,
    adminTurns: turns.filter((t) => t.author === 'admin' && t.kind === 'message').length,
    directEdits: authoring.filter((t) => t.kind === 'edit' && t.status === 'saved').length,
    clarifications: turns.filter((t) => t.author === 'studio' && t.kind === 'clarification').length,
    turnsWithoutDraft: turns.filter(
      (t) => t.author === 'studio' && (t.kind === 'unsupported' || t.kind === 'invalid'),
    ).length,
    refusals: refusalsOf(turns),
    failedTurns: authoring.filter((t) => t.status === 'failed').length,
    publications,
    reviewActions: data.humanAudit.filter(isReview),
    // A tenant's own feature never needs a provider outside review.
    inPolicyProviderActions:
      feature.ownerTenant === undefined ? [] : touching.filter((event) => !isReview(event)),
    hostChanges: changesUpTo(data, live),
  };
}

/** Studio's refusals (`unsupported`, `invalid`), each after the admin message it answered. */
function refusalsOf(turns: readonly TurnRow[]): FeatureMetrics['refusals'] {
  const ordered = turns.toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return ordered.flatMap((turn, index) => {
    if (turn.author !== 'studio' || (turn.kind !== 'unsupported' && turn.kind !== 'invalid')) {
      return [];
    }
    const asked = ordered
      .slice(0, index)
      .findLast((t) => t.author === 'admin' && t.conversationId === turn.conversationId);
    return [{ asked: asked?.text ?? '', said: turn.text, at: turn.createdAt }];
  });
}

/** Every metric of the run, one entry per tenant-owned feature (oldest first). */
export function deriveMetrics(data: RunData): RunMetrics {
  const owned = data.features.filter((feature) => feature.ownerTenant === data.tenant);
  const features = owned
    .map((feature) => featureMetrics(data, feature))
    .toSorted(
      (a, b) =>
        (a.firstPromptAt?.getTime() ?? Number.MAX_SAFE_INTEGER) -
        (b.firstPromptAt?.getTime() ?? Number.MAX_SAFE_INTEGER),
    );
  const attributed = new Set(
    features.flatMap((f) => [...f.reviewActions, ...f.inPolicyProviderActions]),
  );
  return {
    features,
    providerSetupActions: data.humanAudit.filter((event) => !attributed.has(event)),
    policyChanges: data.policyRevisions.filter((r) => r.createdAt > data.freeze.recordedAt),
    contractChanges: data.contractChanges,
    changedAtReport: data.changedAtReport,
  };
}

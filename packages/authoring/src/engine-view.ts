/**
 * What the browser sees of a conversation (ADR-0023, ADR-0033, E3-b): its turns with what each
 * changed, the installed revision's and the last valid draft's previews, the draft's changes
 * against the base (against nothing for a new feature, pages in the navigation first), the
 * edit-mode outline and the change Undo would take back. Never plans, prompts or digests of
 * model output beyond what Technical details shows.
 */

import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';
import type { JsonObject } from '@eachform/server';
import type { AuthoringConversation, AuthoringHistoryEntry } from '@eachform/server/studio';

import type { EnginePlans } from './engine-plans.ts';
import { jsonObject } from './json.ts';
import { publishedRefusal, refusal } from './loop.ts';
import { blankPlan } from './ops/blank.ts';
import { normalizePlan } from './ops/normalize.ts';
import { menusOutline } from './outline-menus.ts';
import { regionsOutline } from './outline-regions.ts';
import { outlineOf } from './outline.ts';
import { previewOf } from './preview.ts';
import { changesOf, reviewOf } from './review.ts';
import { pageTitles, tenantNotes } from './tenant-text.ts';
import type { TenantWords } from './tenant-text.ts';
import { turnView } from './turn-records.ts';

/** The turn Undo takes back: the newest change not undone yet, if it can be. */
export function undoTarget(
  history: readonly AuthoringHistoryEntry[],
): AuthoringHistoryEntry | undefined {
  const undone = new Set(history.flatMap((entry) => (entry.undoes ? [entry.undoes] : [])));
  for (const entry of history.toReversed()) {
    if (entry.undoes !== null || undone.has(entry.turnId) || entry.changes.length === 0) continue;
    return entry.undoable ? entry : undefined;
  }
  return undefined;
}

/** The base as the browser sees it (never the plan itself); `null` for a new feature. */
function baseView(conversation: AuthoringConversation) {
  if (conversation.start === 'blank') return null;
  const { version, artifactDigest, manifestDigest, installedAt, origin } = conversation.base;
  return { version, artifactDigest, manifestDigest, installedAt, origin };
}

/** Pages in the navigation first (the preview opens the first added page), then the rest. */
function navigationFirst(plan: FeaturePlan, changes: ReturnType<typeof changesOf>) {
  const inNavigation = (id: string): number => (plan.pages[id]?.navigation ? 1 : 0);
  const pages = changes.filter((change) => change.kind === 'page_added');
  const rest = changes.filter(
    (change) => change.kind !== 'page_added' && change.kind !== 'version',
  );
  return [...pages.toSorted((a, b) => inNavigation(b.subject) - inNavigation(a.subject)), ...rest];
}

export function conversationView(
  conversation: AuthoringConversation,
  plans: EnginePlans,
  catalog: CapabilityCatalog,
  permissionText: (name: string) => string | null,
  words: TenantWords,
): JsonObject {
  const blank = conversation.start === 'blank';
  const begun = plans.startOf(conversation);
  const start = begun.ok ? begun.start : undefined;
  const fixtures = plans.fixturesFor(conversation);
  const admitted = blank
    ? publishedRefusal(conversation)
    : refusal(conversation, conversation.version, begun.ok ? undefined : begun.refusal);
  const notice =
    admitted && admitted.code !== 'stale_draft' && admitted.code !== 'turn_limit'
      ? admitted.message
      : null;
  let draft = null;
  let draftNotice: string | null = null;
  // The regions the conversation may rearrange (ADR-0031), from what the draft is now: also
  // before its first draft, so Studio's region editor can start from the usual layout.
  let current: FeaturePlan | undefined =
    start?.base?.plan ?? blankPlan(conversation.feature, plans.pins);
  if (conversation.draft && start) {
    const evaluation = plans.evaluate(conversation.feature)(conversation.draft.plan);
    if (evaluation.ok && evaluation.lowered && evaluation.checked) {
      const plan = evaluation.checked;
      current = plan;
      // Both normalized: a single `view` and a `views` list of one are the same page.
      const before = normalizePlan(start.base?.plan ?? blankPlan(conversation.feature, plans.pins));
      const after = normalizePlan(plan);
      draft = {
        version: conversation.draft.version,
        planDigest: conversation.draft.planDigest,
        manifestDigest: evaluation.draft.manifestDigest,
        briefDigest: conversation.draft.briefDigest,
        preview: previewOf(evaluation.lowered, fixtures, plan),
        review: reviewOf(plan, permissionText),
        changes: blank
          ? navigationFirst(after, changesOf(before, after, catalog))
          : changesOf(before, after, catalog),
        // Notes in the administrator's words; developer-only warnings are left out.
        warnings: tenantNotes(evaluation.draft.warnings, pageTitles(plan.pages), words),
        outline: outlineOf(plan, catalog, start.published),
      };
    } else {
      draftNotice =
        'The saved draft no longer passes the checks of the current catalog, so it is not shown.';
    }
  }
  const target = undoTarget(conversation.history ?? []);
  return jsonObject({
    conversation: {
      id: conversation.id,
      feature: conversation.feature,
      version: conversation.version,
      state: conversation.state,
      base: baseView(conversation),
      current: blank
        ? conversation.installed === null
        : conversation.installed?.artifactDigest === conversation.base.artifactDigest,
      turnsLeft: Math.max(0, conversation.maxAuthorTurns - conversation.authorTurns),
      pins: conversation.pins,
    },
    notice: notice ?? draftNotice,
    turns: conversation.turns.map((turn) => turnView(turn, words)),
    installed:
      start?.base && !blank
        ? {
            version: conversation.base.version,
            preview: previewOf(start.base.lowered, fixtures, start.base.plan),
          }
        : null,
    draft,
    regions: current === undefined ? [] : regionsOutline(current, catalog),
    // The menus it may arrange (ADR-0041), likewise from what the draft is now.
    menus: current === undefined ? [] : menusOutline(current, catalog),
    candidates: conversation.candidates,
    undo: target ? { turnId: target.turnId, changes: target.changes } : null,
  });
}

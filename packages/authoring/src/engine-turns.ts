/**
 * The saves the engine hands the relay (ADR-0023, E3-b): a model turn's outcome, a direct edit or
 * an undo, and the re-application of a turn whose save lost compare-and-set (the base moved). A
 * saved draft is the turn's final plan with versions raised against the published revision
 * (`versions.ts`), checked and lowered; the turn records its operation batches and the batches that
 * undo it. Nothing here calls a model or the network.
 */

import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';
import type {
  AuthoringConversation,
  AuthoringEdit,
  AuthoringResponse,
  AuthoringSave,
  AuthoringTurnFacts,
} from '@eachform/server/studio';

import { layoutOnly, layoutStart } from './engine-layout-start.ts';
import type { EnginePlans, TurnStart } from './engine-plans.ts';
import { jsonObject } from './json.ts';
import { nextPhase } from './loop.ts';
import { invertOps } from './ops/invert.ts';
import { parsePlanOps } from './ops/parse.ts';
import { rebaseOps, REBASED_NOTE } from './ops/rebase.ts';
import { MAX_BATCH_OPS, OPS_VERSION } from './ops/types.ts';
import type { PlanOp, PlanOpBatch } from './ops/types.ts';
import type { LoweredBundle } from './plan/lower.ts';
import { DRAFT_KEPT, problemNext, problemText } from './tenant-text.ts';
import type { TenantWords } from './tenant-text.ts';
import { MAX_STORED_CHANGES, outcomeBody } from './turn-records.ts';
import type { TurnOutcome } from './turn.ts';
import { withVersions } from './versions.ts';

type Json = Record<string, unknown>;

export interface TurnContext {
  readonly catalog: CapabilityCatalog;
  readonly contract: unknown;
  readonly plans: EnginePlans;
  /** The host's words for what the administrator reads. */
  readonly words?: TenantWords;
}

/** The base a save names: none for a new feature (ADR-0033). */
const baseOf = (conversation: AuthoringConversation): string | null =>
  conversation.start === 'blank' ? null : conversation.base.artifactDigest;

const refuse = (code: string, message: string): AuthoringResponse => ({
  kind: 'refuse',
  refusal: { code, message },
});

/** The draft record of `plan` (versions raised, checked, lowered), or `undefined`. */
export function finalDraft(
  context: TurnContext,
  conversation: AuthoringConversation,
  start: TurnStart,
  plan: FeaturePlan,
  briefDigest: string,
):
  | {
      readonly record: NonNullable<AuthoringSave['draft']>;
      readonly plan: FeaturePlan;
      readonly lowered: LoweredBundle;
    }
  | undefined {
  const versioned = withVersions(plan, start.published);
  const evaluation = context.plans.evaluate(conversation.feature)(versioned);
  if (!evaluation.ok || !evaluation.lowered || !evaluation.checked) return undefined;
  return {
    plan: evaluation.checked,
    lowered: evaluation.lowered,
    record: {
      plan: jsonObject(evaluation.draft.plan),
      planDigest: evaluation.draft.planDigest,
      manifestDigest: evaluation.draft.manifestDigest,
      briefDigest,
    },
  };
}

const flat = (batches: readonly PlanOpBatch[]): PlanOp[] => batches.flatMap((batch) => batch.ops);

/**
 * The batches that undo `batches` applied to `start` (one batch; a whole-plan replacement when the
 * exact inverse is longer than a batch), or `null` when there is nothing to go back to (a new
 * feature's first draft).
 */
export function inverseOf(
  start: TurnStart,
  batches: readonly PlanOpBatch[],
): ReturnType<typeof jsonObject>[] | null {
  if (start.blank || batches.length === 0) return null;
  let ops: PlanOp[];
  try {
    ops = invertOps(start.plan, flat(batches));
  } catch {
    ops = [];
  }
  if (ops.length === 0 || ops.length > MAX_BATCH_OPS) {
    ops = [{ op: 'replacePlan', plan: start.plan }];
  }
  return [jsonObject({ opsVersion: OPS_VERSION, ops })];
}

function facts(
  kind: 'model' | 'edit',
  start: TurnStart,
  batches: readonly PlanOpBatch[],
  changes: readonly string[],
  undoes: string | null = null,
): AuthoringTurnFacts {
  return {
    kind,
    batches: batches.map((batch) => jsonObject(batch)),
    inverse: inverseOf(start, batches),
    changes: [...changes],
    undoes,
  };
}

/** A model turn's save. */
export function modelSave(
  context: TurnContext,
  conversation: AuthoringConversation,
  start: TurnStart,
  message: string,
  outcome: TurnOutcome,
  briefDigest: string,
): AuthoringResponse {
  let result = outcome;
  let draft: AuthoringSave['draft'] = null;
  if (outcome.kind === 'draft') {
    const { checked } = context.plans.evaluate(conversation.feature)(outcome.draft.plan);
    const final = checked && finalDraft(context, conversation, start, checked, briefDigest);
    if (final) {
      draft = final.record;
      result = {
        ...outcome,
        draft: {
          ...outcome.draft,
          plan: final.record.plan,
          planDigest: final.record.planDigest,
          manifestDigest: final.record.manifestDigest,
        },
      };
    } else {
      result = {
        kind: 'invalid',
        reason: 'plan',
        explanation:
          'Studio’s draft did not pass the final checks. Nothing was changed: your last valid preview is kept.',
        problems: [],
        diagnostics: [],
        attempts: outcome.attempts,
      };
    }
  }
  const batches = result.kind === 'draft' ? (result.batches ?? []) : [];
  return {
    kind: 'save',
    save: {
      expectedVersion: conversation.version,
      baseArtifactDigest: baseOf(conversation),
      state: nextPhase(result.kind, conversation.draft !== null),
      message: { text: message },
      reply: { kind: result.kind, body: outcomeBody(result) },
      draft,
      turn: facts('model', start, batches, result.kind === 'draft' ? (result.changes ?? []) : []),
    },
  };
}

const PAST = /^(?:[A-Z][a-z]*ed|Hid|Set|Made|Put|Gave|Undid)\b/u;

/**
 * `Renamed “A” to “B”` → `You renamed “A” to “B”`; a line that is not a past-tense verb
 * (`Tasks on this job now sorts by …`) stays as it is.
 */
function yours(line: string): string {
  return PAST.test(line) ? `You ${line.charAt(0).toLowerCase()}${line.slice(1)}` : line;
}

const rewrites = (batches: readonly PlanOpBatch[]): boolean =>
  batches.some((batch) => batch.ops.some((op) => op.op === 'replacePlan'));

/** Parses stored or sent batches; `undefined` when any does not parse. */
function batchesOf(values: readonly unknown[]): PlanOpBatch[] | undefined {
  const batches: PlanOpBatch[] = [];
  for (const value of values) {
    const parsed = parsePlanOps(value);
    if (!parsed.ok) return undefined;
    batches.push(parsed.batch);
  }
  return batches;
}

/**
 * `batches` re-applied in order onto `start` (stable ids), with their changelog, or the first
 * reason they do not apply: a rebase conflict in product words, or the checker's problem.
 */
function reapply(
  context: TurnContext,
  start: TurnStart,
  batches: readonly PlanOpBatch[],
):
  | { readonly ok: true; readonly plan: FeaturePlan; readonly lines: string[] }
  | { readonly ok: false; readonly reason: string; readonly next?: string } {
  let plan = start.plan;
  const lines: string[] = [];
  for (const batch of batches) {
    const result = rebaseOps(plan, batch.ops, {
      catalog: context.catalog,
      contract: context.contract,
      published: start.published,
      authoredOn: plan,
    });
    if (!result.ok) {
      const conflict = result.conflicts[0]?.text;
      const problem = result.problems.find((item) => item.severity === 'error');
      if (conflict) {
        // A conflict is already in product words.
        return { ok: false, reason: `${conflict.charAt(0).toUpperCase()}${conflict.slice(1)}.` };
      }
      // A checker problem reads as a plain sentence, with what to do instead where there is one.
      const next = problemNext(problem?.code ?? '', context.words);
      return {
        ok: false,
        reason: problemText(problem?.code ?? '', context.words),
        ...(next === undefined ? {} : { next }),
      };
    }
    plan = result.plan;
    lines.push(...result.changelog.map((line) => line.text));
  }
  return { ok: true, plan, lines };
}

/** A direct edit or an undo (no model call). */
export function editSave(
  context: TurnContext,
  conversation: AuthoringConversation,
  start: TurnStart,
  expectedVersion: number,
  edit: AuthoringEdit,
): AuthoringResponse {
  const undo = 'undo' in edit ? edit.undo : undefined;
  const batches = batchesOf(undo ? undo.inverse : ['ops' in edit ? edit.ops : undefined]);
  // A new feature's first draft comes from a request, or from the region editor (a layout).
  if (start.blank && (undo || !batches || !layoutOnly(batches))) {
    return refuse('no_draft', 'Ask Studio for a first draft, then edit it here.');
  }
  if (!batches || batches.length === 0) {
    return refuse(
      undo ? 'undo_unavailable' : 'edit_invalid',
      undo
        ? 'That change can’t be undone.'
        : 'Studio couldn’t read that edit. Reload Studio and try again.',
    );
  }
  if (expectedVersion !== conversation.version && rewrites(batches)) {
    return undo
      ? refuse('undo_refused', 'That change can’t be undone any more: the draft changed since.')
      : refuse('edit_conflict', 'The draft changed in another window. Your edit was not saved.');
  }
  const from = start.blank ? layoutStart(start, context.catalog, batches) : start;
  const applied = reapply(context, from, batches);
  if (!applied.ok) {
    return undo
      ? refuse('undo_refused', `That change can’t be undone any more. ${applied.reason}`)
      : refuse(
          'edit_refused',
          `Studio couldn’t make that change. ${applied.reason} ${DRAFT_KEPT}${applied.next === undefined ? '' : ` ${applied.next}`}`,
        );
  }
  if (applied.lines.length === 0) return refuse('no_change', 'Nothing changed.');
  const final = finalDraft(
    context,
    conversation,
    start,
    applied.plan,
    conversation.draft?.briefDigest ?? context.plans.pins.catalog,
  );
  if (!final)
    return refuse(
      'edit_refused',
      'Studio couldn’t make that change: the draft would not pass its checks.',
    );
  const changes =
    expectedVersion === conversation.version ? applied.lines : [...applied.lines, REBASED_NOTE];
  const text = undo
    ? `You undid: ${undo.changes[0] ?? 'the last change'}${undo.changes.length > 1 ? ` (and ${undo.changes.length - 1} more)` : ''}`
    : `${yours(applied.lines[0] ?? '')}${applied.lines.length > 1 ? ` (and ${applied.lines.length - 1} more)` : ''}`;
  return {
    kind: 'save',
    save: {
      expectedVersion: conversation.version,
      baseArtifactDigest: baseOf(conversation),
      state: 'previewing',
      message: null,
      reply: {
        kind: 'edit',
        body: {
          text,
          changes: changes.slice(0, MAX_STORED_CHANGES),
          ...(undo ? { undoes: undo.turnId } : {}),
        },
      },
      draft: final.record,
      turn: facts('edit', start, batches, changes, undo?.turnId ?? null),
    },
  };
}

/** Changed while Studio was working (a model turn whose base moved and does not re-apply). */
export const DRAFT_MOVED =
  'Your draft changed while Studio was working, so this change wasn’t saved. Your request is back in the box: send it again to apply it to the latest draft.';

/** A turn re-applied onto the newer saved draft of `conversation`. */
export function rebaseSave(
  context: TurnContext,
  conversation: AuthoringConversation,
  start: TurnStart,
  save: AuthoringSave,
): AuthoringResponse {
  const turn = save.turn;
  const moved = (reason?: string): AuthoringResponse =>
    turn?.kind === 'edit'
      ? refuse(
          'edit_conflict',
          reason ? `${reason}. Your edit was not saved.` : 'Your edit no longer applies.',
        )
      : refuse('draft_moved', DRAFT_MOVED);
  if (!turn || turn.batches.length === 0) {
    // Nothing to re-apply (a question, an unsupported request, an invalid answer).
    return save.draft === null
      ? { kind: 'save', save: { ...save, expectedVersion: conversation.version } }
      : moved();
  }
  const batches = batchesOf(turn.batches);
  // A whole-plan rewrite cannot be merged with the other window's changes: it would undo them.
  if (!batches || rewrites(batches)) return moved();
  const from = start.blank ? layoutStart(start, context.catalog, batches) : start;
  const applied = reapply(context, from, batches);
  if (!applied.ok) return moved(applied.reason);
  const final = finalDraft(
    context,
    conversation,
    start,
    applied.plan,
    save.draft?.briefDigest ?? context.plans.pins.catalog,
  );
  if (!final) return moved();
  const changes = [...applied.lines, REBASED_NOTE];
  const body: Json = { ...save.reply.body, changes: changes.slice(0, MAX_STORED_CHANGES) };
  if (save.reply.kind === 'draft') {
    body['planDigest'] = final.record.planDigest;
    body['manifestDigest'] = final.record.manifestDigest;
  }
  return {
    kind: 'save',
    save: {
      ...save,
      expectedVersion: conversation.version,
      baseArtifactDigest: baseOf(conversation),
      reply: { kind: save.reply.kind, body: jsonObject(body) },
      draft: final.record,
      turn: { ...facts(turn.kind, start, batches, changes, turn.undoes) },
    },
  };
}

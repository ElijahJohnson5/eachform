/**
 * The two kinds of step of an action sequence (ADR-0018), each with its authority check (run
 * just before the step, and once for every remaining step before the first one runs) and its
 * execution:
 *
 * - **transition**: the record the runtime resolved for the step (never an id from the browser)
 *   must exist; the page's access class allows `transition` with the record's **stored** anchor
 *   (roles first, then the host rule); the record is at the version the browser saw and its
 *   field holds one of `from`; only that field becomes `to`, validated against the collection's
 *   schema and written with compare-and-set. The write carries an attempt tag derived from
 *   (execution, step), so a retry recognizes its own write instead of repeating or refusing it.
 * - **action**: input built on the server from the tree (`form.*` values, `slot.*` route
 *   context, `data.*` the SDK resolved for the page), then the host action through the same
 *   `prepareAction`/`executeAction` as every action call (host `authorize`, idempotency per key,
 *   audit). The key is derived from (execution, step, input), or the key a previous attempt of
 *   the same execution journaled, so a known outcome is replayed and never repeated.
 */

import { createHash } from 'node:crypto';

import { digestJson } from '@eachform/protocol';
import type {
  ActionStep,
  FormNode,
  PageSubmitRequest,
  ResolvedPanel,
  ResolvedRecord,
  SlotPanel,
  TransitionStep,
} from '@eachform/protocol';

import { executeAction, prepareAction } from './actions.ts';
import type { ActionCall, PreparedAction } from './actions.ts';
import { RouteError } from './browser-route.ts';
import { ActionError } from './errors.ts';
import type { JsonObject } from './json-data.ts';
import type { PageDependencies } from './page-route.ts';
import { PanelDrop, anchorOf, authorizeAccess, evaluate, pageAccess } from './panels.ts';
import type { CheckedPanel, PanelScope } from './panels.ts';
import { StorageConflictError } from './storage/errors.ts';
import type { FeatureRecord } from './storage/record.ts';
import { auditSubmit } from './submit-audit.ts';
import type { SubmitTrail } from './submit-audit.ts';
import { Conflict, attemptTag, sameWrite, storageFailure } from './submit-handler.ts';

/** One execution of a page form's steps, as established by the page submit route. */
export interface SequenceContext {
  readonly deps: PageDependencies;
  readonly trail: SubmitTrail;
  readonly scope: PanelScope;
  readonly panel: ResolvedPanel;
  readonly checked: CheckedPanel;
  readonly body: PageSubmitRequest;
  readonly form: FormNode;
  /** The submitted values, checked against the form's fields. */
  readonly values: JsonObject;
  /** The page's data as the SDK resolved it for this user at the render gate. */
  readonly data: SlotPanel['data'];
  /** The execution id: (tenant, feature, page, form, actor, idempotency key). */
  readonly execution: string;
  /** The page panel as it renders now, or `undefined`. */
  readonly refresh: () => Promise<SlotPanel | undefined>;
}

/**
 * Why a step did not succeed. `definite`: it did not take effect (a retry may run it); otherwise
 * its outcome is unknown. `answer` is what the route says when nothing else was done.
 */
export class StepFailure extends Error {
  readonly code: string;
  readonly definite: boolean;
  readonly answer: RouteError | ActionError;

  constructor(code: string, definite: boolean, answer: RouteError | ActionError) {
    super(code);
    this.code = code;
    this.definite = definite;
    this.answer = answer;
  }
}

function failure(error: unknown): StepFailure {
  if (error instanceof StepFailure) return error;
  if (error instanceof ActionError) {
    // The action store decides: these may have taken effect, so they are never run again.
    const unknown =
      error.code === 'action_timeout' ||
      error.code === 'action_outcome_unknown' ||
      error.code === 'action_in_progress';
    return new StepFailure(error.code, !unknown, error);
  }
  if (error instanceof RouteError) return new StepFailure(error.code, true, error);
  throw error;
}

// --- transition --------------------------------------------------------------------------------

/** The tag a transition's write carries: the same for every attempt of one execution and step. */
function transitionAttempt(context: SequenceContext, step: TransitionStep): string {
  return attemptTag(
    createHash('sha256')
      .update(['eachform.sequence.transition', context.execution, step.id].join('\n'))
      .digest('hex')
      .slice(0, 32),
  );
}

/** The record a transition step moves: the one the runtime resolved for it. */
export function transitionTarget(context: SequenceContext, step: TransitionStep): ResolvedRecord {
  const resolved = context.panel.forms?.[context.form.id]?.steps?.find((s) => s.id === step.id);
  if (resolved?.transition === undefined) {
    throw new StepFailure('not_found', true, new RouteError('not_found', 'no record to move'));
  }
  return resolved.transition;
}

/**
 * Reads the record and asks the access class for `transition` on its stored anchor.
 *
 * @throws {StepFailure} `not_found`, `forbidden` (403) or `unavailable` (503); definite
 */
export async function authorizeTransition(
  context: SequenceContext,
  step: TransitionStep,
): Promise<FeatureRecord> {
  const { scope, panel, checked, form } = context;
  const target = transitionTarget(context, step);
  const access = pageAccess(checked, target.collection);
  const store = checked.store;
  if (!store) throw failure(new RouteError('unavailable', 'storage is not configured', 'error'));
  let stored: FeatureRecord | null;
  try {
    stored = await store.collection(target.collection).get(target.id);
  } catch (error) {
    throw failure(storageFailure(error, form));
  }
  if (!stored) throw failure(new RouteError('not_found', 'the record does not exist'));
  const anchor = anchorOf(stored, access.anchor);
  if (anchor === null) throw failure(new RouteError('not_found', 'the record has no anchor'));
  try {
    await authorizeAccess(
      scope,
      panel.feature,
      target.collection,
      access,
      'transition',
      anchor,
      target.id,
    );
  } catch (error) {
    if (!(error instanceof PanelDrop)) throw error;
    throw failure(
      error.reason === 'record_unauthorized'
        ? new RouteError('forbidden', 'access class refused transition').saying(error.said)
        : new RouteError('unavailable', `access class: ${error.reason}`, 'error'),
    );
  }
  return stored;
}

/**
 * Runs a transition step on `stored` (just authorized). Returns the version written, or the
 * stored version when this execution's own write is already there.
 *
 * @throws {StepFailure} `version_conflict` and `transition_not_allowed` (409, definite), invalid
 *   record (422, definite), a failed write (unknown: it may have committed)
 */
export async function runTransition(
  context: SequenceContext,
  step: TransitionStep,
  stored: FeatureRecord,
  expectedVersion: number,
): Promise<number> {
  const { scope, form, trail, deps, checked } = context;
  const { field, from, to } = step.transition;
  const target = transitionTarget(context, step);
  const attempt = transitionAttempt(context, step);
  const actorId = scope.context.actor.id;
  const record: JsonObject = { ...stored.body, [field]: to };
  trail.record = { collection: target.collection, id: target.id };
  // This execution's own write, found again by a retry (whatever its journal says).
  if (stored.attempt === attempt && stored.updatedBy === actorId && stored.body[field] === to) {
    return stored.version;
  }
  if (stored.version !== expectedVersion) {
    throw failure(
      new Conflict(`expected ${expectedVersion}`, {
        current: { version: stored.version, value: stored.body },
        panel: (await context.refresh()) ?? null,
      }),
    );
  }
  const current = stored.body[field];
  if (typeof current !== 'string' || !from.includes(current)) {
    throw new StepFailure(
      'transition_not_allowed',
      true,
      new RouteError('transition_not_allowed', `${field} is not in an allowed state`),
    );
  }
  const records = checked.store?.collection(target.collection);
  if (!records) throw failure(new RouteError('unavailable', 'storage is not configured', 'error'));
  try {
    await records.validate(record);
  } catch (error) {
    throw failure(storageFailure(error, form));
  }
  let version: number;
  let replayed = false;
  try {
    ({ version } = await records.save(target.id, record, { expectedVersion, attempt }));
  } catch (error) {
    if (!(error instanceof StorageConflictError)) {
      // A write that failed for another reason may still have committed: unknown, and the
      // attempt tag settles it on the next attempt.
      const answer = storageFailure(error, form);
      throw new StepFailure(answer.code, answer.code === 'invalid_values', answer);
    }
    const now = error.current;
    if (!sameWrite(now, expectedVersion, actorId, record, attempt) || now === null) {
      throw failure(
        new Conflict(`expected ${expectedVersion}`, {
          current: now ? { version: now.version, value: now.body } : null,
          panel: (await context.refresh()) ?? null,
        }),
      );
    }
    ({ version } = now);
    replayed = true;
  }
  trail.record = { collection: target.collection, id: target.id, version };
  await auditSubmit(deps, trail, scope.traceId, replayed ? 'replayed' : 'written');
  return version;
}

// --- action ------------------------------------------------------------------------------------

/** The action's input, from the authoritative tree and server-side sources only. */
function stepInput(context: SequenceContext, step: ActionStep): JsonObject {
  const sources = { slot: context.scope.slotContext, form: context.values, data: context.data };
  return Object.fromEntries(
    Object.entries(step.action.input).map(([name, value]) => [name, evaluate(value, sources)]),
  );
}

/** The step's idempotency key: (execution, step, normalized input), 32 lower-case hex. */
function stepKey(context: SequenceContext, step: ActionStep, input: JsonObject): string {
  return createHash('sha256')
    .update(['eachform.sequence.action', context.execution, step.id, digestJson(input)].join('\n'))
    .digest('hex')
    .slice(0, 32);
}

/**
 * Builds the input and runs the host's `authorize` (no effect). `key` is the one a previous
 * attempt of this execution journaled for the step, if any.
 *
 * @throws {StepFailure} the action's refusal (definite)
 */
export async function prepareStep(
  context: SequenceContext,
  step: ActionStep,
  key: string | undefined,
): Promise<PreparedAction> {
  const { deps, scope, panel, body, form } = context;
  const actions = deps.actionDependencies;
  if (!actions) throw failure(new RouteError('internal', 'actions are not wired', 'error'));
  const input = stepInput(context, step);
  const call: ActionCall = {
    context: scope.context,
    host: scope.host,
    idempotencyKey: key ?? stepKey(context, step, input),
    traceId: scope.traceId,
    feature: panel.feature,
    slot: body.surface,
    panelId: panel.panelId,
    trigger: { kind: 'form', id: form.id },
  };
  try {
    return await prepareAction(actions, step.action.name, input, call);
  } catch (error) {
    throw failure(error);
  }
}

/**
 * Runs a prepared action step at most once per key.
 *
 * @throws {StepFailure} definite (`action_failed` after `run` threw, a refusal) or unknown
 *   (`action_timeout`, `action_outcome_unknown`, `action_in_progress`)
 */
export async function runStep(context: SequenceContext, prepared: PreparedAction): Promise<void> {
  const actions = context.deps.actionDependencies;
  if (!actions) throw failure(new RouteError('internal', 'actions are not wired', 'error'));
  try {
    await executeAction(actions, prepared);
  } catch (error) {
    throw failure(error);
  }
}

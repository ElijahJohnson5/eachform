/**
 * Action sequences on page forms (ADR-0018): one submit of a form with `steps` is one
 * **execution**, identified by (tenant, feature, page, form, actor, idempotency key) and journaled
 * (`sequence-journal.ts`). The browser keeps the key to retry the same execution.
 *
 * State machine of an execution:
 *
 * 1. **Claim.** A new execution journals every step `pending` under a lease. A retry must come
 *    from the same actor with the same normalized input (values, expected version, records,
 *    route context), else `idempotency_conflict` (409); while another attempt holds the lease,
 *    `sequence_in_progress` (409); a completed execution is replayed (200, nothing runs).
 * 2. **Authorize.** Every step not yet done is authorized before the first one runs (a common
 *    refusal leaves nothing behind), and each again just before it runs.
 * 3. **Run** steps in order, skipping those that succeeded in an earlier attempt, journaling each
 *    outcome; stop at the first that does not succeed: `failed` (definitely not done) or
 *    `unknown` (may have taken effect: timed out, outcome unknown, a write that failed midway).
 * 4. **Answer.** All succeeded: `completed`, 200 with the refreshed panel and the steps. Nothing
 *    done and the failure definite: the journal is removed and the answer is that step's own
 *    (403, 404, 409 `version_conflict`/`transition_not_allowed`, 422, the action's problem), as
 *    if the submit had been a single write. Otherwise `sequence_incomplete` (500) with `outcome`
 *    `partial` (a retry resumes after the last success) or `unresolved` (a step is `unknown`;
 *    a retry re-checks it through its attempt tag or idempotency key and never repeats it), the
 *    steps and the refreshed panel. Success is never reported before every step succeeded.
 */

import { createHash } from 'node:crypto';

import { digestJson, validateValue } from '@eachform/protocol';
import type { ActionStep, SubmitStep, TransitionStep } from '@eachform/protocol';

import type { PreparedAction } from './actions.ts';
import { RouteError } from './browser-route.ts';
import { ActionError, problemResponse } from './errors.ts';
import { describeError } from './logger.ts';
import { JOURNAL_LEASE_MS, JOURNAL_TTL_MS } from './sequence-journal.ts';
import type { Journal, JournalPort, JournalScope, JournalStep } from './sequence-journal.ts';
import {
  StepFailure,
  authorizeTransition,
  prepareStep,
  runStep,
  runTransition,
} from './sequence-steps.ts';
import type { SequenceContext } from './sequence-steps.ts';
import type { FeatureRecord } from './storage/record.ts';
import { checkValues } from './submit-handler.ts';

export type { SequenceContext } from './sequence-steps.ts';

/** What the page submit route established before the sequence (no values or data yet). */
export type SequenceRequest = Omit<SequenceContext, 'values' | 'data' | 'execution'>;

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

function isTransition(step: SubmitStep): step is TransitionStep {
  return 'transition' in step;
}

function executionOf(request: SequenceRequest): string {
  const { scope, panel, form, body } = request;
  return createHash('sha256')
    .update(
      [
        'eachform.sequence',
        scope.context.tenantId,
        panel.feature,
        panel.panelId,
        form.id,
        scope.context.actor.id,
        body.idempotencyKey,
      ].join('\n'),
    )
    .digest('hex')
    .slice(0, 32);
}

/** A journal step without the code of an earlier attempt's failure (it is about to succeed). */
function settled(step: JournalStep): JournalStep {
  const { code: _earlier, ...rest } = step;
  return rest;
}

/** The steps as answered to the browser. */
function outcomes(steps: readonly JournalStep[]) {
  return steps.map(({ id, kind, state, code }) => ({
    id,
    kind,
    state,
    ...(code === undefined ? {} : { code }),
  }));
}

/** Records one execution's journal; a lost write is logged (step keys still prevent repeats). */
class Recorder {
  readonly #port: JournalPort;
  readonly #scope: JournalScope;
  readonly #context: SequenceContext;
  #version: number | null;
  #base: Omit<Journal, 'steps' | 'leaseUntil'>;

  constructor(
    port: JournalPort,
    scope: JournalScope,
    context: SequenceContext,
    version: number | null,
    base: Omit<Journal, 'steps' | 'leaseUntil'>,
  ) {
    this.#port = port;
    this.#scope = scope;
    this.#context = context;
    this.#version = version;
    this.#base = base;
  }

  /** Writes the steps; `false` when the entry changed meanwhile (another attempt took it). */
  async save(steps: readonly JournalStep[], lease: boolean): Promise<boolean> {
    const journal: Journal = {
      ...this.#base,
      leaseUntil: lease ? Date.now() + JOURNAL_LEASE_MS : 0,
      steps,
    };
    try {
      const version = await this.#port.write(this.#scope, journal, this.#version);
      if (version === undefined) return false;
      this.#version = version;
      return true;
    } catch (error) {
      this.#context.deps.logger.error('eachform.sequence.journal_failed', {
        traceId: this.#context.scope.traceId,
        execution: this.#scope.execution,
        detail: describeError(error),
      });
      return true;
    }
  }

  /** Removes the entry of an execution that changed nothing. */
  async release(): Promise<void> {
    if (this.#version === null) return;
    try {
      await this.#port.remove(this.#scope, this.#version);
    } catch (error) {
      this.#context.deps.logger.warn('eachform.sequence.release_failed', {
        traceId: this.#context.scope.traceId,
        detail: describeError(error),
      });
    }
  }
}

/** Claims the execution (new, or a retry), or answers it: replayed, conflict, in progress. */
async function claim(
  port: JournalPort,
  scope: JournalScope,
  context: SequenceContext,
  inputDigest: string,
  steps: readonly SubmitStep[],
): Promise<{ recorder: Recorder; known: JournalStep[] } | { done: JournalStep[] }> {
  const { scope: panelScope, panel, form } = context;
  const now = Date.now();
  const found = await port.read(scope);
  const live = found !== null && found.journal.expiresAt > now ? found.journal : undefined;
  if (live !== undefined) {
    if (
      live.actorId !== panelScope.context.actor.id ||
      live.inputDigest !== inputDigest ||
      live.page !== panel.panelId ||
      live.form !== form.id ||
      live.steps.length !== steps.length
    ) {
      throw new RouteError('idempotency_conflict', 'the key was used for another submit');
    }
    if (live.steps.every((step) => step.state === 'succeeded')) return { done: [...live.steps] };
    if (live.leaseUntil > now) {
      throw new RouteError('sequence_in_progress', 'another attempt holds the execution');
    }
  }
  const known: JournalStep[] =
    live === undefined
      ? steps.map((step) => ({
          id: step.id,
          kind: isTransition(step) ? 'transition' : 'action',
          state: 'pending',
        }))
      : [...live.steps];
  const recorder = new Recorder(port, scope, context, found?.version ?? null, {
    actorId: panelScope.context.actor.id,
    page: panel.panelId,
    form: form.id,
    inputDigest,
    createdAt: live?.createdAt ?? now,
    expiresAt: (live?.createdAt ?? now) + JOURNAL_TTL_MS,
  });
  if (!(await recorder.save(known, true))) {
    throw new RouteError('sequence_in_progress', 'another attempt claimed the execution');
  }
  return { recorder, known };
}

type Checked = FeatureRecord | PreparedAction;

/** Authority of one step: the stored record a transition moves, or the prepared action. */
async function authorize(
  context: SequenceContext,
  step: SubmitStep,
  known: JournalStep,
): Promise<Checked> {
  return isTransition(step)
    ? authorizeTransition(context, step)
    : prepareStep(context, step, known.key);
}

/** The answer once every step succeeded: the refreshed panel and the steps. */
async function completed(context: SequenceContext, steps: readonly JournalStep[]) {
  const result = { panel: (await context.refresh()) ?? null, steps: outcomes(steps) };
  validateValue('submit-response', result);
  return new Response(JSON.stringify(result), { status: 200, headers: JSON_HEADERS });
}

/** The answer of an execution that did not complete (`sequence_incomplete`, 500). */
async function incomplete(context: SequenceContext, steps: readonly JournalStep[]) {
  const unresolved = steps.some((step) => step.state === 'unknown');
  const details = {
    type: 'about:blank',
    title: unresolved ? 'Outcome unknown' : 'Partly done',
    status: 500,
    detail: unresolved
      ? 'A step may have taken effect, but its result is unknown. It is not repeated; check before trying again.'
      : 'Some steps were done and a later one failed. Submit again to finish; done steps are not repeated.',
    code: 'sequence_incomplete',
    traceId: context.scope.traceId,
  };
  const extra = {
    outcome: unresolved ? 'unresolved' : 'partial',
    steps: outcomes(steps),
    panel: (await context.refresh()) ?? null,
  };
  validateValue('submit-problem', { ...details, ...extra });
  return problemResponse(details, extra);
}

/** A step's own answer when nothing was done: a route error is thrown, an action answered. */
async function refusal(context: SequenceContext, failure: StepFailure): Promise<Response> {
  if (failure.answer instanceof RouteError) throw failure.answer;
  const panel = await context.refresh();
  return problemResponse(failure.answer.toProblemDetails(), { panel: panel ?? null });
}

/**
 * Runs a page form's action sequence (see the module comment). The render gate, values and
 * journal claim come first; route errors are thrown for the page submit route to answer.
 *
 * @throws {RouteError}
 */
export async function runSequence(request: SequenceRequest): Promise<Response> {
  const { deps, form, body, panel, scope } = request;
  const steps = form.submit.steps ?? [];
  const rendered = await request.refresh();
  if (!rendered) throw new RouteError('not_found', 'the page does not render for this user');
  const values = checkValues(form, body.values, rendered.data, {
    slot: scope.slotContext,
    now: rendered.now,
  });
  const expected = body.expectedVersion;
  if (steps.some(isTransition) ? typeof expected !== 'number' : expected !== undefined) {
    throw new RouteError('bad_request', 'expectedVersion is required exactly with a transition');
  }
  const port = deps.journal;
  if (!port) throw new RouteError('unavailable', 'storage is not configured', 'error');
  const execution = executionOf(request);
  const context: SequenceContext = { ...request, values, data: rendered.data, execution };
  const inputDigest = digestJson({
    values,
    expectedVersion: expected ?? null,
    pageContext: body.pageContext,
    steps: panel.forms?.[form.id]?.steps ?? [],
  });
  const journalScope = { tenantId: scope.context.tenantId, feature: panel.feature, execution };
  const claimed = await claim(port, journalScope, context, inputDigest, steps);
  if ('done' in claimed) return completed(context, claimed.done);
  const { recorder, known } = claimed;
  const log = (step: JournalStep): void =>
    deps.logger.info('eachform.sequence.step', {
      traceId: scope.traceId,
      execution,
      feature: panel.feature,
      page: panel.panelId,
      step: step.id,
      state: step.state,
      ...(step.code === undefined ? {} : { code: step.code }),
    });

  let failed: StepFailure | undefined;
  const checked = new Map<number, Checked>();
  // 2. Authorize every remaining step before anything runs.
  for (const [index, step] of steps.entries()) {
    const entry = known[index];
    if (entry === undefined || entry.state === 'succeeded') continue;
    try {
      // oxlint-disable-next-line no-await-in-loop -- in order: the first refusal stops
      checked.set(index, await authorize(context, step, entry));
    } catch (error) {
      if (!(error instanceof StepFailure)) throw error;
      known[index] = { ...entry, state: 'failed', code: error.code };
      failed = error;
      break;
    }
  }
  // 3. Run them in order, each authorized again just before it runs (the first one was, above).
  let first = true;
  for (const [index, step] of steps.entries()) {
    const entry = known[index];
    if (failed !== undefined || entry === undefined || entry.state === 'succeeded') continue;
    try {
      // oxlint-disable-next-line no-await-in-loop -- steps run one after the other
      const check = first ? checked.get(index) : await authorize(context, step, entry);
      first = false;
      if (isTransition(step)) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- authorize's result
        const stored = check as FeatureRecord;
        // oxlint-disable-next-line no-await-in-loop -- in order
        const version = await runTransition(context, step, stored, expected ?? 0);
        known[index] = { ...settled(entry), state: 'succeeded', version };
      } else {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- authorize's result
        const prepared = check as PreparedAction;
        known[index] = { ...entry, key: prepared.call.idempotencyKey };
        // The key is journaled before the action runs, so a retry uses it whatever happens.
        // oxlint-disable-next-line no-await-in-loop -- in order
        await recorder.save(known, true);
        // oxlint-disable-next-line no-await-in-loop -- in order
        await runStep(context, prepared);
        known[index] = {
          ...settled(entry),
          key: prepared.call.idempotencyKey,
          state: 'succeeded',
        };
      }
    } catch (error) {
      if (!(error instanceof StepFailure)) throw error;
      const current = known[index] ?? entry;
      known[index] = { ...current, state: error.definite ? 'failed' : 'unknown', code: error.code };
      failed = error;
    }
    log(known[index] ?? entry);
    // oxlint-disable-next-line no-await-in-loop -- in order
    await recorder.save(known, failed === undefined);
  }

  // 4. Answer.
  if (known.every((step) => step.state === 'succeeded')) {
    await recorder.save(known, false);
    return completed(context, known);
  }
  const nothingDone = !known.some((step) => step.state === 'succeeded' || step.state === 'unknown');
  if (nothingDone && failed !== undefined) {
    await recorder.release();
    return refusal(context, failed);
  }
  await recorder.save(known, false);
  deps.logger.warn('eachform.sequence.incomplete', {
    traceId: scope.traceId,
    execution,
    feature: panel.feature,
    page: panel.panelId,
  });
  return incomplete(context, known);
}

export type { ActionStep, TransitionStep };
export { ActionError };

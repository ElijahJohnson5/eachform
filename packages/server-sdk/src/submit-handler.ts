/**
 * Same-origin submit route (`protocol/README.md`, "Submitting"): a user submits a feature form or
 * presses a feature button. The body is a protocol `submit-request`; the answer a
 * `submit-response` (200) or a `submit-problem`.
 *
 * Flow: the slot route's protections unchanged (`browser-route.ts`: method, CSRF header, same
 * origin, content type, 16 KiB, strict parse; tenant and actor from `resolveContext` before any
 * lookup) → the slot and its context schema → **re-resolve the slot through the runtime**
 * (`resolve-slot`, signed, response MAC checked, validated as a protocol `slot-resolution`) for
 * the authoritative tree; nothing the browser says about the tree is used, only the names it
 * picks → the panel by (feature, panelId) in that resolution → every host-side panel check
 * (`panels.ts`: allowlisted and registered resources and actions) → the form or button by id →
 * the panel must **render for this user now**, before anything the user sent is looked at: every
 * resource's per-actor `authorize` passes and its records read (WP-P2R finding 7: a user who may
 * not see the panel gets a uniform 404 and none of their values reaches a validator), so a form
 * never writes the record of something its user may not see.
 *
 * A form: values only for the form's own fields, typed like the fields, then the collection's
 * record schema and size (the feature store's write-time validation) → `thenAction` input
 * mapped from literals, `slot.*` and `form.*` → host `authorize` (refusal: nothing is written) →
 * record write through the feature store with compare-and-set against `expectedVersion` (409
 * with the current record on conflict), at the record the runtime resolved for the form
 * (`forms[formId].saveRecord`) → the action, idempotent by key → 200 with the refreshed panel. A
 * button: its input mapped from literals, `slot.*` and `data.*` (data resolved by the SDK, never
 * sent by the browser) → the full action path → 200 with the refreshed panel.
 *
 * **Ordering and atomicity.** Feature storage and the host's tables are different stores, so the
 * record write and the action cannot commit atomically. The record is written first and the
 * action second, and the action is authorized before the write, so the common refusal leaves
 * nothing behind. If the action fails after the write (it throws, times out, storage for its
 * result fails), the record stays written: feature data is non-authoritative (spec §12) and the
 * host's tables hold the authoritative effect, which did not happen or is unknown. The answer is
 * the action's problem details **with the refreshed panel**, which shows the saved record and its
 * new version, so the UI stays consistent and the user can simply submit again (a new attempt:
 * new key, the new version). A transport retry of the same attempt (same key) is safe: a write
 * whose stored result already equals it (same attempt key, same body, same actor, exactly one
 * version later) counts as done, and the action replays its stored result or runs if it never
 * completed. Another attempt (a new key) on the same stale version is a 409 conflict.
 */

import { ProtocolError, parseDocument, validateValue } from '@eachform/protocol';
import type {
  ButtonNode,
  FormNode,
  FormSubmission,
  ResolvedPanel,
  ResolvedRecord,
  SlotPanel,
  SubmitRequest,
  SubmitResponse,
} from '@eachform/protocol';

import { executeAction, prepareAction } from './actions.ts';
import type { ActionCall, ActionDependencies, PreparedAction } from './actions.ts';
import { Limiter } from './async.ts';
import {
  DEFAULT_MAX_CONCURRENT_RESOURCE_CALLS,
  DEFAULT_MAX_RESOURCE_CALLS,
  DEFAULT_RESOURCE_TIMEOUT_MS,
  RouteError,
  authenticate,
  lookUpSlot,
  readBrowserPost,
  resolveSlot,
} from './browser-route.ts';
import type { SlotHandlerDependencies } from './browser-route.ts';
import { newDiagnosticId, newTraceId } from './context.ts';
import { ActionError, problemResponse } from './errors.ts';
import type { JsonObject } from './json-data.ts';
import { describeError } from './logger.ts';
import {
  PanelDrop,
  authorizeRecord,
  checkPanel,
  findButton,
  findForm,
  logDrop,
  panelFields,
  planPanel,
  runPanel,
} from './panels.ts';
import type { CheckedPanel, PanelScope } from './panels.ts';
import { StorageConflictError } from './storage/errors.ts';
import { SubmitTrail, actorFields, auditSubmit } from './submit-audit.ts';
import { Conflict, InvalidValues, problem } from './submit-problems.ts';
import { attemptTag, checkValues, mapInput, sameWrite, storageFailure } from './submit-values.ts';

export { Conflict, InvalidValues, Refused, problem } from './submit-problems.ts';
export { attemptTag, checkValues, sameWrite, storageFailure } from './submit-values.ts';

/** Largest submit body: the protocol's `submit-request` pre-parse limit. */
export const SUBMIT_BODY_BYTES = 16_384;

interface Submission {
  readonly trail: SubmitTrail;
  readonly deps: SlotHandlerDependencies;
  readonly actions: ActionDependencies;
  readonly scope: PanelScope;
  readonly panel: ResolvedPanel;
  readonly checked: CheckedPanel;
  readonly call: ActionCall;
}

/** The panel as the slot route would serve it now, or `undefined` if it no longer renders. */
async function refresh(submission: Submission): Promise<SlotPanel | undefined> {
  const { scope, panel, deps } = submission;
  const plan = planPanel(scope, panel, {
    remaining: deps.options.maxResourceCallsPerRequest ?? DEFAULT_MAX_RESOURCE_CALLS,
  });
  if (!plan) return undefined;
  const limiter = new Limiter(
    deps.options.maxConcurrentResourceCalls ?? DEFAULT_MAX_CONCURRENT_RESOURCE_CALLS,
  );
  const served = await runPanel(scope, limiter, plan);
  if (!served) return undefined;
  try {
    validateValue('slot-response', { panels: [served] });
  } catch (error) {
    deps.logger.error('eachform.submit.panel_invalid', {
      traceId: scope.traceId,
      detail: describeError(error),
    });
    return undefined;
  }
  return served;
}

/**
 * The panel as it renders for this user right now, or a 404: a submit is accepted only for a
 * panel the user can see, so every resource's per-actor `authorize` gates the write too (a form
 * never writes the record of a job its user may not read).
 */
async function rendersNow(submission: Submission): Promise<SlotPanel> {
  const panel = await refresh(submission);
  if (!panel) throw new RouteError('not_found', 'the panel does not render for this user');
  return panel;
}

/** The action's problem details plus the refreshed panel (the UI's consistent view). */
async function actionProblem(submission: Submission, error: ActionError): Promise<Response> {
  const panel = await refresh(submission);
  return problemResponse(error.toProblemDetails(), { panel: panel ?? null });
}

async function prepare(
  submission: Submission,
  name: string,
  input: JsonObject,
): Promise<PreparedAction | Response> {
  try {
    return await prepareAction(submission.actions, name, input, submission.call);
  } catch (error) {
    if (error instanceof ActionError) return error.toResponse();
    throw error;
  }
}

async function finish(
  submission: Submission,
  prepared: PreparedAction | undefined,
): Promise<Response | SubmitResponse> {
  if (prepared) {
    try {
      await executeAction(submission.actions, prepared);
    } catch (error) {
      if (error instanceof ActionError) return actionProblem(submission, error);
      throw error;
    }
  }
  const panel = await refresh(submission);
  return { panel: panel ?? null };
}

/**
 * The slot's `records.authorize` for writing `target` (WP-P2R finding 2): the render gate only
 * asked about reading it. A refusal is 403 (the user sees the form, so it exists for them); a
 * hook that throws or misses its deadline is 503. Nothing is written or run either way.
 */
async function authorizeWrite(submission: Submission, target: ResolvedRecord): Promise<void> {
  const { checked, scope, panel } = submission;
  // checkPanel drops a saving panel in a slot without `records`; never reached without it.
  if (!checked.records) throw new RouteError('not_found', 'records are not allowed in the slot');
  try {
    await authorizeRecord(scope, checked.records, panel.feature, target, 'write');
  } catch (error) {
    if (!(error instanceof PanelDrop)) throw error;
    if (error.reason === 'record_unauthorized') {
      throw new RouteError('forbidden', 'records.authorize refused the write');
    }
    throw new RouteError('unavailable', `records.authorize: ${error.reason}`, 'error');
  }
}

async function submitForm(
  submission: Submission,
  body: FormSubmission,
  form: FormNode,
): Promise<Response | SubmitResponse> {
  const { checked, deps, scope, panel, trail } = submission;
  // The render gate first (WP-P2R finding 7): a user who may not see the panel gets the same 404
  // whatever they send, learns nothing about the form or its record schema, and none of their
  // values reaches a validator.
  const rendered = await rendersNow(submission);
  const values = checkValues(form, body.values, rendered.data, {
    slot: scope.slotContext,
    now: rendered.now,
  });
  const { thenAction } = form.submit;
  // The record the runtime resolved for this form (its id substituted), never the browser's.
  const target: ResolvedRecord | undefined = panel.forms?.[form.id]?.saveRecord;
  if (target) trail.record = { collection: target.collection, id: target.id };
  const store = checked.store;
  if (target) {
    if (body.expectedVersion === undefined) {
      throw new RouteError('bad_request', 'expectedVersion is required to save a record');
    }
    if (!store) throw new RouteError('unavailable', 'storage is not configured', 'error');
    try {
      await store.collection(target.collection).validate(values);
    } catch (error) {
      throw storageFailure(error, form);
    }
  } else if (body.expectedVersion !== undefined) {
    throw new RouteError('bad_request', 'expectedVersion without saveRecord');
  }
  if (target) await authorizeWrite(submission, target);

  // Authorize the action before anything is written: a refusal leaves no record behind.
  let prepared: PreparedAction | undefined;
  if (thenAction) {
    const input = mapInput(thenAction.input, { slot: scope.slotContext, form: values });
    const result = await prepare(submission, thenAction.name, input);
    if (result instanceof Response) return result;
    prepared = result;
  }

  if (target && store && body.expectedVersion !== undefined) {
    const expectedVersion = body.expectedVersion;
    const actorId = scope.context.actor.id;
    const attempt = attemptTag(body.idempotencyKey);
    let version: number | undefined;
    let replayed = false;
    try {
      const written = await store
        .collection(target.collection)
        .save(target.id, values, { expectedVersion, attempt });
      ({ version } = written);
    } catch (error) {
      if (!(error instanceof StorageConflictError)) throw storageFailure(error, form);
      const { current } = error;
      if (!sameWrite(current, expectedVersion, actorId, values, attempt)) {
        throw new Conflict(`expected ${String(expectedVersion)}`, {
          current: current ? { version: current.version, value: current.body } : null,
          panel: (await refresh(submission)) ?? null,
        });
      }
      version = current?.version;
      replayed = true;
    }
    deps.logger.info('eachform.submit.record_written', {
      traceId: scope.traceId,
      ...actorFields(trail),
      feature: panel.feature,
      panelId: panel.panelId,
      formId: form.id,
      collection: target.collection,
      version,
      replayed,
    });
    trail.record = {
      collection: target.collection,
      id: target.id,
      ...(version === undefined ? {} : { version }),
    };
    await auditSubmit(deps, trail, scope.traceId, replayed ? 'replayed' : 'written');
  }
  return finish(submission, prepared);
}

async function pressButton(
  submission: Submission,
  button: ButtonNode,
): Promise<Response | SubmitResponse> {
  // `data.*` inputs come from the SDK's own resolution of the panel, never from the browser.
  const { data } = await rendersNow(submission);
  const input = mapInput(button.input, { slot: submission.scope.slotContext, data });
  const prepared = await prepare(submission, button.action, input);
  if (prepared instanceof Response) return prepared;
  return finish(submission, prepared);
}

function isForm(body: SubmitRequest): body is FormSubmission {
  return Object.hasOwn(body, 'formId');
}

async function handle(
  deps: SlotHandlerDependencies,
  request: Request,
  traceId: string,
  trail: SubmitTrail,
): Promise<Response> {
  const maxBodyBytes = Math.min(deps.options.maxBodyBytes ?? SUBMIT_BODY_BYTES, SUBMIT_BODY_BYTES);
  const bytes = await readBrowserPost(deps, request, maxBodyBytes);
  let body: SubmitRequest;
  try {
    body = parseDocument('submit-request', bytes);
  } catch (error) {
    if (error instanceof ProtocolError) throw new RouteError('bad_request', `body ${error.stage}`);
    throw error;
  }

  // Identity only from the session, before any name is looked up.
  const { trusted, host } = await authenticate(deps, request);
  trail.context = trusted;
  trail.idempotencyKey = body.idempotencyKey;
  const actions = deps.actionDependencies;
  if (!actions) throw new RouteError('internal', 'actions are not wired', 'error');
  if (deps.slots.has(body.slot)) trail.slot = body.slot;
  const slot = lookUpSlot(deps, body.slot, body.slotContext);
  // The authoritative tree: what the runtime resolves for this tenant now, never the browser's.
  const resolution = await resolveSlot(deps, request, slot, trusted, body.slotContext, traceId);
  const panel = resolution.panels.find(
    (candidate) => candidate.feature === body.feature && candidate.panelId === body.panelId,
  );
  if (!panel) throw new RouteError('not_found', 'panel is not in the resolution');
  trail.feature = panel.feature;
  trail.panelId = panel.panelId;

  const scope: PanelScope = {
    deps,
    slot,
    slotContext: body.slotContext,
    context: trusted,
    host,
    traceId,
    resourceTimeoutMs: deps.options.resourceTimeoutMs ?? DEFAULT_RESOURCE_TIMEOUT_MS,
  };
  let checked: CheckedPanel;
  try {
    checked = checkPanel(scope, panel);
  } catch (error) {
    logDrop(scope, panelFields(scope, panel, newDiagnosticId()), error);
    if (error instanceof PanelDrop && error.reason === 'storage_not_configured') {
      throw new RouteError('unavailable', 'storage is not configured', 'error');
    }
    throw new RouteError('not_found', 'the panel fails the host checks');
  }

  const submission = (trigger: FormNode | ButtonNode): Submission => ({
    trail,
    deps,
    actions,
    scope,
    panel,
    checked,
    call: {
      context: trusted,
      host,
      idempotencyKey: body.idempotencyKey,
      traceId,
      feature: panel.feature,
      slot: slot.name,
      panelId: panel.panelId,
      trigger: { kind: trigger.type, id: trigger.id },
    },
  });
  let trigger: FormNode | ButtonNode;
  let result: Response | SubmitResponse;
  if (isForm(body)) {
    const form = findForm(panel.tree.root, body.formId);
    // Action sequences exist on pages only (the runtime refuses them in slot trees).
    if (!form || form.submit.steps) throw new RouteError('not_found', 'no such form in the panel');
    trigger = form;
    trail.trigger = { kind: 'form', id: form.id };
    result = await submitForm(submission(form), body, form);
  } else {
    const button = findButton(panel.tree.root, body.buttonId);
    if (!button) throw new RouteError('not_found', 'no such button in the panel');
    trigger = button;
    trail.trigger = { kind: 'button', id: button.id };
    result = await pressButton(submission(button), button);
  }
  if (result instanceof Response) return result;
  try {
    validateValue('submit-response', result);
  } catch (error) {
    throw new RouteError('internal', `submit-response invalid: ${describeError(error)}`, 'error');
  }
  deps.logger.info('eachform.submit.succeeded', {
    traceId,
    slot: slot.name,
    feature: panel.feature,
    panelId: panel.panelId,
    trigger: trigger.id,
    refreshed: result.panel !== null,
  });
  return new Response(JSON.stringify(result), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

/**
 * The submit route handler. Never throws: failures are `application/problem+json` (protocol
 * `submit-problem`, RFC 9457) with a stable `code`, the `traceId` and, for server-side failures,
 * a `diagnosticId`.
 */
export async function handleSubmitRequest(
  deps: SlotHandlerDependencies,
  request: Request,
): Promise<Response> {
  const traceId = newTraceId();
  const trail = new SubmitTrail();
  try {
    return await handle(deps, request, traceId, trail);
  } catch (error) {
    const routeError =
      error instanceof RouteError
        ? error
        : new RouteError('internal', describeError(error), 'error');
    const exposeDiagnostic =
      routeError.code === 'unavailable' ||
      routeError.code === 'internal' ||
      routeError.code === 'busy';
    const diagnosticId = exposeDiagnostic ? newDiagnosticId() : undefined;
    deps.logger[routeError.level]('eachform.submit.request_failed', {
      traceId,
      diagnosticId,
      ...actorFields(trail),
      code: routeError.code,
      detail: routeError.log,
    });
    // A refusal of an identified user is audited; one before the session is known is not.
    await auditSubmit(deps, trail, traceId, 'refused', routeError.code);
    let extra: Readonly<Record<string, unknown>> = {};
    if (routeError instanceof Conflict) extra = routeError.extra;
    else if (routeError instanceof InvalidValues && routeError.errors.length > 0) {
      extra = { errors: routeError.errors.slice(0, 32) };
    }
    return problem(routeError.code, traceId, diagnosticId, extra, routeError.said);
  }
}

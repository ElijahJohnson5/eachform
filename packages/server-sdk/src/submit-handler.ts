/**
 * Same-origin submit route (draft §4): a user submits a feature form or presses a feature button.
 *
 * Flow: the slot route's protections unchanged (`browser-route.ts`: method, CSRF header, same
 * origin, content type, 16 KiB, strict parse; tenant and actor from `resolveContext` before any
 * lookup) → the slot and its context schema → **re-resolve the slot through the runtime**
 * (signed, response MAC checked) for the authoritative tree; nothing the browser says about the
 * tree is used, only the names it picks → the panel by (feature, panelId) in that resolution →
 * every host-side panel check (`panels.ts`: allowlisted resources and actions, declared
 * collections, form/schema fit) → the form or button by id → (after the cheap value checks) the
 * panel must **render for this user now**: every resource's per-actor `authorize` passes and the
 * stored record is valid, so a form never writes the record of something its user may not see.
 *
 * A form: values only for the form's own fields, typed like the fields, then the collection
 * schema and size → `thenAction` input mapped from literals, `slot.*` and `form.*` → host
 * `authorize` (refusal: nothing is written) → record write with compare-and-set against
 * `expectedVersion` (409 with the current record on conflict) → the action, idempotent by key →
 * 200 with the refreshed panel. A button: its input mapped from literals, `slot.*` and `data.*`
 * (data resolved by the SDK, never sent by the browser) → the full action path → 200 with the
 * refreshed panel.
 *
 * **Ordering and atomicity.** Feature storage and the host's tables are different stores, so the
 * record write and the action cannot commit atomically. The record is written first and the
 * action second (draft §4), and the action is authorized before the write, so the common refusal
 * leaves nothing behind. If the action fails after the write (it throws, times out, storage for
 * its result fails), the record stays written: feature data is non-authoritative (spec §12) and
 * the host's tables hold the authoritative effect, which did not happen or is unknown. The
 * answer is the action's problem details **with the refreshed panel**, which shows the saved
 * record and its new version, so the UI stays consistent and the user can simply submit again
 * (a new attempt: new key, the new version). A transport retry of the same attempt (same key)
 * is safe: a write whose stored result already equals it (same body, same actor, exactly one
 * version later) counts as done, and the action replays its stored result or runs if it never
 * completed.
 */

import { ProtocolError, canonicalize } from '@adaptive/protocol';

import { executeAction, prepareAction } from './actions.ts';
import type { ActionCall, ActionDependencies, PreparedAction } from './actions.ts';
import { Limiter } from './async.ts';
import {
  DEFAULT_MAX_CONCURRENT_RESOURCE_CALLS,
  DEFAULT_MAX_RESOURCE_CALLS,
  DEFAULT_RESOURCE_TIMEOUT_MS,
  ROUTE_STATUS,
  RouteError,
  authenticate,
  lookUpSlot,
  readBrowserPost,
  resolveSlot,
} from './browser-route.ts';
import type { RouteErrorCode, SlotHandlerDependencies } from './browser-route.ts';
import { newDiagnosticId, newTraceId } from './context.ts';
import { ActionError, problemResponse } from './errors.ts';
import type { RecordScope, StoredRecord } from './feature-store.ts';
import type { JsonObject, JsonValue } from './json-data.ts';
import { describeError } from './logger.ts';
import {
  PanelDrop,
  checkPanel,
  evaluate,
  findTrigger,
  formFields,
  logDrop,
  panelFields,
  planPanel,
  runPanel,
} from './panels.ts';
import type { CheckedPanel, PanelScope } from './panels.ts';
import {
  SUBMIT_REQUEST_LIMITS,
  parseSubmitRequest,
  validateDraftSlotResponse,
} from './phase2-draft.ts';
import type {
  ButtonNode,
  DraftResolvedPanel,
  DraftSlotPanel,
  FieldNode,
  FormNode,
  SubmitRequest,
  SubmitResponse,
} from './phase2-draft.ts';

const TITLES: Readonly<Record<RouteErrorCode, string>> = {
  method_not_allowed: 'Method not allowed',
  forbidden: 'Forbidden',
  unsupported_media_type: 'Unsupported media type',
  payload_too_large: 'Payload too large',
  bad_request: 'Bad request',
  unknown_slot: 'Not found',
  not_found: 'Not found',
  unauthenticated: 'Not signed in',
  invalid_values: 'Invalid values',
  version_conflict: 'Changed by someone else',
  unavailable: 'Unavailable',
  internal: 'Internal error',
};

const DETAILS: Readonly<Record<RouteErrorCode, string>> = {
  method_not_allowed: 'Use POST.',
  forbidden: 'This request is not allowed.',
  unsupported_media_type: 'Send application/json.',
  payload_too_large: 'The request is too large.',
  bad_request: 'The request is malformed.',
  unknown_slot: 'This form or button does not exist.',
  not_found: 'This form or button does not exist.',
  unauthenticated: 'Sign in and try again.',
  invalid_values: 'Some values are not valid.',
  version_conflict: 'This record was changed after you opened it. Review the current values.',
  unavailable: 'This cannot be done right now. Try again later.',
  internal: 'Something went wrong.',
};

/** Thrown with the extra problem members (current record, refreshed panel) of a 409. */
class Conflict extends RouteError {
  readonly extra: Readonly<Record<string, unknown>>;

  constructor(log: string, extra: Readonly<Record<string, unknown>>) {
    super('version_conflict', log);
    this.extra = extra;
  }
}

function problem(
  code: RouteErrorCode,
  traceId: string,
  diagnosticId: string | undefined,
  extra: Readonly<Record<string, unknown>> = {},
): Response {
  return problemResponse(
    {
      type: 'about:blank',
      title: TITLES[code],
      status: ROUTE_STATUS[code],
      detail: DETAILS[code],
      code,
      traceId,
      ...(diagnosticId === undefined ? {} : { diagnosticId }),
    },
    extra,
    code === 'method_not_allowed' ? { allow: 'POST' } : {},
  );
}

// --- Values -------------------------------------------------------------------------------------

const DEFAULT_MAX_TEXT = 500;

/** Why a value does not fit its field (no value in the message). */
function fieldProblem(field: FieldNode, value: JsonValue): string | undefined {
  if (field.type === 'checkbox') return typeof value === 'boolean' ? undefined : 'not a boolean';
  if (field.type === 'select') {
    return typeof value === 'string' && field.options.some((option) => option.value === value)
      ? undefined
      : 'not one of the options';
  }
  if (field.inputType === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'not a number';
    if (field.min !== undefined && value < field.min) return 'below min';
    if (field.max !== undefined && value > field.max) return 'above max';
    return undefined;
  }
  if (typeof value !== 'string') return 'not a string';
  // Code points, as JSON Schema `maxLength` counts them.
  // oxlint-disable-next-line typescript/no-misused-spread -- code points on purpose
  return [...value].length > (field.maxLength ?? DEFAULT_MAX_TEXT) ? 'too long' : undefined;
}

/**
 * The submitted values, accepted only for the form's own fields and typed like them.
 *
 * @throws {RouteError} `invalid_values`
 */
function checkValues(form: FormNode, values: Readonly<Record<string, JsonValue>>): JsonObject {
  const fields = new Map(formFields(form).map((field) => [field.name, field]));
  const accepted: JsonObject = {};
  for (const [name, value] of Object.entries(values)) {
    const field = fields.get(name);
    if (!field) throw new RouteError('invalid_values', `${name} is not a field of form ${form.id}`);
    const problemText = fieldProblem(field, value);
    if (problemText) throw new RouteError('invalid_values', `${name}: ${problemText}`);
    accepted[name] = value;
  }
  return accepted;
}

/** Maps an action input template (literals and bindings) against trusted sources. */
function mapInput(
  template: Readonly<Record<string, unknown>>,
  sources: Readonly<Record<string, unknown>>,
): JsonObject {
  return Object.fromEntries(
    Object.entries(template).map(([field, expression]) => [field, evaluate(expression, sources)]),
  );
}

// --- Flow ---------------------------------------------------------------------------------------

interface Submission {
  readonly deps: SlotHandlerDependencies;
  readonly actions: ActionDependencies;
  readonly scope: PanelScope;
  readonly panel: DraftResolvedPanel;
  readonly checked: CheckedPanel;
  readonly body: SubmitRequest;
  readonly call: ActionCall;
}

/** The panel as the slot route would serve it now, or `undefined` if it no longer renders. */
async function refresh(submission: Submission): Promise<DraftSlotPanel | undefined> {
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
    validateDraftSlotResponse({ panels: [served] });
  } catch (error) {
    deps.logger.error('adaptive.submit.panel_invalid', {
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
 * never writes the record of a job its user may not read) and the stored record is valid.
 */
async function rendersNow(submission: Submission): Promise<DraftSlotPanel> {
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
  const response: SubmitResponse = { panel: panel ?? null };
  return response;
}

function sameWrite(
  current: StoredRecord | null,
  expectedVersion: number | null,
  actorId: string,
  value: JsonObject,
): boolean {
  return (
    current !== null &&
    current.version === (expectedVersion ?? 0) + 1 &&
    current.updatedBy === actorId &&
    canonicalize(current.value) === canonicalize(value)
  );
}

async function submitForm(
  submission: Submission,
  form: FormNode,
): Promise<Response | SubmitResponse> {
  const { body, checked, deps, scope, panel } = submission;
  const values = checkValues(form, body.values ?? {});
  const { saveRecord, thenAction } = form.submit;
  const target = checked.formTargets.find((candidate) => candidate.form.id === form.id);
  if (saveRecord) {
    if (body.expectedVersion === undefined) {
      throw new RouteError('bad_request', 'expectedVersion is required to save a record');
    }
    const collection = checked.collections.get(saveRecord.collection);
    if (!collection || !target)
      throw new RouteError('internal', 'form target not checked', 'error');
    const problems = collection.check(values);
    if (problems) throw new RouteError('invalid_values', `record ${problems.join('; ')}`);
    if (new TextEncoder().encode(canonicalize(values)).length > collection.maxRecordBytes) {
      throw new RouteError('invalid_values', 'record too large');
    }
  } else if (body.expectedVersion !== undefined) {
    throw new RouteError('bad_request', 'expectedVersion without saveRecord');
  }
  await rendersNow(submission);

  // Authorize the action before anything is written: a refusal leaves no record behind.
  let prepared: PreparedAction | undefined;
  if (thenAction) {
    const input = mapInput(thenAction.input, { slot: body.slotContext, form: values });
    const result = await prepare(submission, thenAction.name, input);
    if (result instanceof Response) return result;
    prepared = result;
  }

  if (saveRecord && target && body.expectedVersion !== undefined) {
    const records = deps.records;
    if (!records) throw new RouteError('unavailable', 'storage is not configured', 'error');
    const recordScope: RecordScope = {
      appId: deps.appId,
      environment: deps.environment,
      tenantId: scope.context.tenantId,
      feature: panel.feature,
    };
    const actorId = scope.context.actor.id;
    let written;
    try {
      written = await records.put(
        recordScope,
        target.collection,
        target.id,
        values,
        body.expectedVersion,
        actorId,
      );
    } catch (error) {
      throw new RouteError('unavailable', `record write ${describeError(error)}`, 'error');
    }
    if (!written.ok && !sameWrite(written.current, body.expectedVersion, actorId, values)) {
      const { current } = written;
      throw new Conflict(`expected ${String(body.expectedVersion)}`, {
        current: current ? { version: current.version, value: current.value } : null,
        panel: (await refresh(submission)) ?? null,
      });
    }
    deps.logger.info('adaptive.submit.record_written', {
      traceId: scope.traceId,
      feature: panel.feature,
      panelId: panel.panelId,
      formId: form.id,
      collection: target.collection,
      version: written.ok ? written.record.version : written.current?.version,
      replayed: !written.ok,
    });
  }
  return finish(submission, prepared);
}

async function pressButton(
  submission: Submission,
  button: ButtonNode,
): Promise<Response | SubmitResponse> {
  const { body } = submission;
  if (body.values !== undefined || body.expectedVersion !== undefined) {
    throw new RouteError('bad_request', 'values or expectedVersion sent for a button');
  }
  // `data.*` inputs come from the SDK's own resolution of the panel, never from the browser.
  const { data } = await rendersNow(submission);
  const input = mapInput(button.input, { slot: body.slotContext, data });
  const prepared = await prepare(submission, button.action, input);
  if (prepared instanceof Response) return prepared;
  return finish(submission, prepared);
}

async function handle(
  deps: SlotHandlerDependencies,
  request: Request,
  traceId: string,
): Promise<Response> {
  const maxBodyBytes = deps.options.maxBodyBytes ?? SUBMIT_REQUEST_LIMITS.maxBytes;
  const bytes = await readBrowserPost(deps, request, maxBodyBytes);
  let body: SubmitRequest;
  try {
    body = parseSubmitRequest(bytes, maxBodyBytes);
  } catch (error) {
    if (error instanceof ProtocolError) throw new RouteError('bad_request', `body ${error.stage}`);
    throw error;
  }

  // Identity only from the session, before any name is looked up.
  const { trusted, host } = await authenticate(deps, request);
  const actions = deps.actionDependencies;
  if (!actions) throw new RouteError('internal', 'actions are not wired', 'error');
  const slot = lookUpSlot(deps, body.slot, body.slotContext);
  // The authoritative tree: what the runtime resolves for this tenant now, never the browser's.
  const resolution = await resolveSlot(deps, request, slot, trusted, body.slotContext, traceId);
  const panel = resolution.panels.find(
    (candidate) => candidate.feature === body.feature && candidate.panelId === body.panelId,
  );
  if (!panel) throw new RouteError('not_found', 'panel is not in the resolution');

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
  const submission: Submission = {
    deps,
    actions,
    scope,
    panel,
    checked,
    body,
    call: {
      context: trusted,
      host,
      idempotencyKey: body.idempotencyKey,
      traceId,
      feature: panel.feature,
      slot: slot.name,
      panelId: panel.panelId,
    },
  };

  const trigger =
    body.formId === undefined
      ? findTrigger(panel.tree.root, 'button', body.buttonId ?? '')
      : findTrigger(panel.tree.root, 'form', body.formId);
  if (!trigger) throw new RouteError('not_found', 'no such form or button in the panel');
  const result =
    trigger.type === 'form'
      ? await submitForm(submission, trigger)
      : await pressButton(submission, trigger);
  if (result instanceof Response) return result;
  deps.logger.info('adaptive.submit.succeeded', {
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
 * The submit route handler. Never throws: failures are `application/problem+json` (RFC 9457)
 * with a stable `code`, the `traceId` and, for server-side failures, a `diagnosticId`.
 */
export async function handleSubmitRequest(
  deps: SlotHandlerDependencies,
  request: Request,
): Promise<Response> {
  const traceId = newTraceId();
  try {
    return await handle(deps, request, traceId);
  } catch (error) {
    const routeError =
      error instanceof RouteError
        ? error
        : new RouteError('internal', describeError(error), 'error');
    const exposeDiagnostic = routeError.code === 'unavailable' || routeError.code === 'internal';
    const diagnosticId = exposeDiagnostic ? newDiagnosticId() : undefined;
    deps.logger[routeError.level]('adaptive.submit.request_failed', {
      traceId,
      diagnosticId,
      code: routeError.code,
      detail: routeError.log,
    });
    return problem(
      routeError.code,
      traceId,
      diagnosticId,
      routeError instanceof Conflict ? routeError.extra : {},
    );
  }
}

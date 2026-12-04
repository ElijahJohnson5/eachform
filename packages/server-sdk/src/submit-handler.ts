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

import { createHash } from 'node:crypto';

import { ProtocolError, canonicalize, parseDocument, validateValue } from '@eachform/protocol';
import type {
  ButtonNode,
  FieldError,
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
import type { JsonObject, JsonValue } from './json-data.ts';
import { describeError } from './logger.ts';
import {
  PanelDrop,
  authorizeRecord,
  checkPanel,
  evaluate,
  findButton,
  findForm,
  formFields,
  logDrop,
  panelFields,
  planPanel,
  runPanel,
} from './panels.ts';
import type { CheckedPanel, FieldNode, PanelScope } from './panels.ts';
import { StorageConflictError, StorageError } from './storage/errors.ts';
import type { FeatureRecord } from './storage/record.ts';
import { SubmitTrail, actorFields, auditSubmit } from './submit-audit.ts';

/** Largest submit body: the protocol's `submit-request` pre-parse limit. */
export const SUBMIT_BODY_BYTES = 16_384;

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
  record_limit: 'Limit reached',
  transition_not_allowed: 'Not allowed in this state',
  idempotency_conflict: 'Request key reused',
  sequence_in_progress: 'In progress',
  busy: 'Busy',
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
  record_limit: 'No more records can be saved here.',
  transition_not_allowed: 'This record is no longer in a state that allows this. Reload it.',
  idempotency_conflict: 'This request key was already used for a different request.',
  sequence_in_progress: 'The same request is still being processed. Try again shortly.',
  busy: 'Too many changes at once. Try again.',
  unavailable: 'This cannot be done right now. Try again later.',
  internal: 'Something went wrong.',
};

/** Thrown with the extra problem members of a 409 (current record, refreshed panel). */
export class Conflict extends RouteError {
  readonly extra: Readonly<Record<string, unknown>>;

  constructor(log: string, extra: Readonly<Record<string, unknown>>) {
    super('version_conflict', log);
    this.extra = extra;
  }
}

/** Thrown with the field errors of a 422 (protocol `submit-problem` `errors`). */
export class InvalidValues extends RouteError {
  readonly errors: readonly FieldError[];

  constructor(log: string, errors: readonly FieldError[]) {
    super('invalid_values', log);
    this.errors = errors;
  }
}

export function problem(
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

/** Why a value does not fit its field, as plain text for the user (never the value). */
function fieldProblem(field: FieldNode, value: JsonValue): string | undefined {
  if (field.type === 'checkbox')
    return typeof value === 'boolean' ? undefined : 'Must be checked or unchecked.';
  if (field.type === 'select') {
    return typeof value === 'string' && field.options.some((option) => option.value === value)
      ? undefined
      : 'Choose one of the options.';
  }
  if (field.inputType === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'Must be a number.';
    if (field.min !== undefined && value < field.min) return `Must be at least ${field.min}.`;
    if (field.max !== undefined && value > field.max) return `Must be at most ${field.max}.`;
    return undefined;
  }
  if (typeof value !== 'string') return 'Must be text.';
  const max = field.maxLength ?? DEFAULT_MAX_TEXT;
  // Code points, as JSON Schema `maxLength` counts them.
  // oxlint-disable-next-line typescript/no-misused-spread -- code points on purpose
  return [...value].length > max ? `Must be at most ${max} characters.` : undefined;
}

/**
 * The submitted values, accepted only for the form's own fields and typed like them.
 *
 * @throws {RouteError} `invalid_values` (with field errors)
 */
export function checkValues(
  form: FormNode,
  values: Readonly<Record<string, JsonValue | undefined>>,
): JsonObject {
  const fields = new Map(formFields(form).map((field) => [field.name, field]));
  const accepted: JsonObject = {};
  const errors: FieldError[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) continue; // parsed JSON never holds undefined
    const field = fields.get(name);
    // A name the form does not have: refuse the whole submit without naming it back.
    if (!field) throw new RouteError('invalid_values', `${name} is not a field of form ${form.id}`);
    const message = fieldProblem(field, value);
    if (message) errors.push({ field: name, message });
    else accepted[name] = value;
  }
  if (errors.length > 0) {
    throw new InvalidValues(`fields ${errors.map((error) => error.field).join(', ')}`, errors);
  }
  return accepted;
}

const FIELD_PATH = /^\/([a-z][a-zA-Z0-9]{0,31})(?:\/|$)/;
const REQUIRED = /^\/? ?must have required property '([a-z][a-zA-Z0-9]{0,31})'$/;

/**
 * Field errors from the record schema's validation details (`/path message`), for the fields
 * they name. Messages are the SDK's own; schema messages and values are never echoed.
 */
function schemaFieldErrors(details: readonly string[], form: FormNode): FieldError[] {
  const fields = new Set(formFields(form).map((field) => field.name));
  const errors = new Map<string, string>();
  for (const detail of details) {
    const [path = '', ...rest] = detail.split(' ');
    const required = REQUIRED.exec(`${path} ${rest.join(' ')}`.trim());
    const field = required?.[1] ?? FIELD_PATH.exec(path)?.[1];
    if (field === undefined || !fields.has(field) || errors.has(field)) continue;
    errors.set(field, required ? 'This field is required.' : 'This value is not allowed.');
  }
  return [...errors].map(([field, message]) => ({ field, message }));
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
 * The tag a write stores for its attempt: a digest of the attempt's idempotency key (domain
 * separated, so the key itself is never stored next to the record).
 */
export function attemptTag(idempotencyKey: string): string {
  return createHash('sha256').update(`eachform.submit.attempt\n${idempotencyKey}`).digest('hex');
}

/**
 * Whether `current` is exactly this write already done: a transport retry of **the same
 * attempt** (same idempotency key, WP-P2R finding 5), not merely the same values. A second
 * attempt with a new key on a stale version is a conflict like anyone else's.
 */
export function sameWrite(
  current: FeatureRecord | null,
  expectedVersion: number | null,
  actorId: string,
  body: JsonObject,
  attempt: string,
): boolean {
  return (
    current !== null &&
    current.version === (expectedVersion ?? 0) + 1 &&
    current.updatedBy === actorId &&
    current.attempt === attempt &&
    canonicalize(current.body) === canonicalize(body)
  );
}

/**
 * Maps a feature store failure on the submit path to the route's answer.
 *
 * - `invalid_record`, `record_too_large`: 422 `invalid_values` (field errors where the schema
 *   names a field of the form)
 * - `record_limit`: 409 `record_limit`
 * - `busy`: 503 `busy` (retry)
 * - anything else (an incompatible or invalid collection, a corrupt stored record, a backend
 *   failure): 500 `internal`; the panel's own read would have dropped it
 */
export function storageFailure(error: unknown, form: FormNode): RouteError {
  if (!(error instanceof StorageError)) {
    return new RouteError('unavailable', `record write ${describeError(error)}`, 'error');
  }
  switch (error.code) {
    case 'invalid_record':
      return new InvalidValues('record schema', schemaFieldErrors(error.details, form));
    case 'record_too_large':
      return new InvalidValues('record too large', []);
    case 'record_limit':
      return new RouteError('record_limit', error.message);
    case 'busy':
      return new RouteError('busy', error.message, 'warn');
    default:
      return new RouteError('internal', `record ${error.code}: ${error.message}`, 'error');
  }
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
  await rendersNow(submission);
  const values = checkValues(form, body.values);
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
    return problem(routeError.code, traceId, diagnosticId, extra);
  }
}

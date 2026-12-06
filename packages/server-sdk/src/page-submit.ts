/**
 * Same-origin page submit route (M2 slice 4, ADR-0016): a user submits a form of a feature page
 * that creates or updates a record of the feature's own collection. The body is a protocol
 * `page-submit-request`; the answer a `submit-response` (200, the refreshed page panel or `null`)
 * or a `submit-problem`.
 *
 * Flow: the slot route's protections unchanged (method, CSRF header, same origin, content type,
 * 16 KiB, strict parse; tenant and actor from `resolveContext` before any lookup) → the page
 * surface and its route context schema → **re-resolve the page through the runtime**
 * (`resolve-page`, signed, response MAC checked) and admit it again (audience, the surface's
 * `authorize` for `open`): nothing the browser says about the page is used, only the names it
 * picks → the panel must be the (feature, pageId) the browser names → every host-side panel
 * check (`panels.ts`, page mode: each collection declares `access` naming a registered access
 * class that allows each operation) → the form by id, which must write a record and trigger no
 * action → the page must **render for this user now** (every read and list authorized), before
 * any value is looked at → values only for the form's own fields, typed like them.
 *
 * - `createRecord`: the record is the form's values plus the `set` values the runtime
 *   substituted from the page's route context (the anchor among them); schema and size checked;
 *   the access class allows `create` with that anchor; the id is derived from (tenant, feature,
 *   collection, actor, idempotency key), so a transport retry of the same attempt finds its own
 *   record instead of creating a second.
 * - `saveRecord`: the record the runtime resolved (never an id from the browser) must exist; the
 *   class allows `update` with its **stored** anchor; the form's values are merged over the
 *   stored body (the anchor cannot be a form field, so it never changes), fields submitted as
 *   `null` (an emptied date, amount or reference) removed, and written with compare-and-set
 *   against `expectedVersion` (409 with the current record on conflict).
 *
 * - `steps` (ADR-0018): an action sequence, run by `sequence.ts` with its own journal and
 *   answers (a transition of one field, then host actions).
 *
 * A refusal by the access class is 403 (the user sees the form, so it exists for them); a host
 * rule that throws or misses its deadline is 503. Nothing is written either way. Every write and
 * every refusal after the user was identified is audited (`submit-audit-event`, `slot` = the
 * page surface, `page` = the slug, `panelId` = the page id).
 */

import { createHash } from 'node:crypto';

import { ProtocolError, parseDocument, validateValue } from '@eachform/protocol';
import type { FormNode, PageSubmitRequest, ResolvedPanel, SlotPanel } from '@eachform/protocol';

import { Limiter } from './async.ts';
import {
  DEFAULT_MAX_CONCURRENT_RESOURCE_CALLS,
  DEFAULT_MAX_RESOURCE_CALLS,
  RouteError,
  authenticate,
  readBrowserPost,
} from './browser-route.ts';
import { newDiagnosticId, newTraceId } from './context.ts';
import type { JsonObject } from './json-data.ts';
import { describeError } from './logger.ts';
import { runMove } from './page-move.ts';
import { admitPage, lookUpSurface, pageScope } from './page-route.ts';
import type { PageDependencies } from './page-route.ts';
import { findBoard } from './panel-boards.ts';
import {
  PanelDrop,
  anchorOf,
  authorizeAccess,
  checkPanel,
  findForm,
  logDrop,
  pageAccess,
  panelFields,
  planPanel,
  runPanel,
} from './panels.ts';
import type { CheckedPanel, PageAccess, PanelScope } from './panels.ts';
import type { RecordOperation } from './registry.ts';
import { runSequence } from './sequence.ts';
import { StorageConflictError } from './storage/errors.ts';
import type { CollectionStore } from './storage/feature-store.ts';
import type { FeatureRecord } from './storage/record.ts';
import { SubmitTrail, actorFields, auditSubmit } from './submit-audit.ts';
import {
  Conflict,
  InvalidValues,
  Refused,
  SUBMIT_BODY_BYTES,
  attemptTag,
  problem,
  sameWrite,
  storageFailure,
} from './submit-handler.ts';
import { checkSubmission } from './submit-values.ts';

interface PageSubmission {
  readonly deps: PageDependencies;
  readonly trail: SubmitTrail;
  readonly scope: PanelScope;
  readonly panel: ResolvedPanel;
  readonly checked: CheckedPanel;
  readonly body: PageSubmitRequest;
  readonly form: FormNode;
}

/** A form-shaped stand-in for a board (refresh reads only the page, never the form). */
function boardStandIn(id: string): FormNode {
  return { type: 'form', id, submit: { saveRecord: { collection: '', id: '' } }, children: [] };
}

/** The page panel as the page route would serve it now, or `undefined` if it does not render. */
async function refresh(submission: PageSubmission): Promise<SlotPanel | undefined> {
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
    deps.logger.error('eachform.page_submit.panel_invalid', {
      traceId: scope.traceId,
      detail: describeError(error),
    });
    return undefined;
  }
  return served;
}

/**
 * The access class's decision for a write. A refusal is 403; a failing or slow host rule 503.
 *
 * @throws {RouteError}
 */
async function authorizeWrite(
  submission: PageSubmission,
  collection: string,
  access: PageAccess,
  operation: RecordOperation,
  anchor: string,
  recordId?: string,
): Promise<void> {
  const { scope, panel } = submission;
  try {
    await authorizeAccess(scope, panel.feature, collection, access, operation, anchor, recordId);
  } catch (error) {
    if (!(error instanceof PanelDrop)) throw error;
    if (error.reason === 'record_unauthorized') {
      throw new RouteError('forbidden', `access class refused ${operation}`).saying(error.said);
    }
    throw new RouteError('unavailable', `access class: ${error.reason}`, 'error');
  }
}

/** The id of the record one create attempt makes: the same for a retry of the same attempt. */
function createdId(submission: PageSubmission, collection: string): string {
  const { scope, panel, body } = submission;
  return createHash('sha256')
    .update(
      [
        'eachform.page.create',
        scope.context.tenantId,
        panel.feature,
        collection,
        scope.context.actor.id,
        body.idempotencyKey,
      ].join('\n'),
    )
    .digest('base64url')
    .slice(0, 32);
}

/**
 * Writes `record` with compare-and-set; a conflict is a replay of this attempt (done) or a 409
 * with the current record and the refreshed panel.
 */
async function write(
  submission: PageSubmission,
  records: CollectionStore,
  id: string,
  record: JsonObject,
  expectedVersion: number | null,
): Promise<{ readonly version: number | undefined; readonly replayed: boolean }> {
  const { scope, body, form } = submission;
  const attempt = attemptTag(body.idempotencyKey);
  try {
    const written = await records.save(id, record, { expectedVersion, attempt });
    return { version: written.version, replayed: false };
  } catch (error) {
    if (!(error instanceof StorageConflictError)) throw storageFailure(error, form);
    const stored = error.current;
    if (!sameWrite(stored, expectedVersion, scope.context.actor.id, record, attempt)) {
      throw new Conflict(`expected ${String(expectedVersion)}`, {
        current: stored ? { version: stored.version, value: stored.body } : null,
        panel: (await refresh(submission)) ?? null,
      });
    }
    return { version: stored?.version, replayed: true };
  }
}

/** Reads the record a form updates (storage failures map like a write's). */
async function current(
  submission: PageSubmission,
  records: CollectionStore,
  id: string,
): Promise<FeatureRecord | null> {
  try {
    return await records.get(id);
  } catch (error) {
    throw storageFailure(error, submission.form);
  }
}

async function submit(submission: PageSubmission): Promise<SlotPanel | undefined> {
  const { checked, deps, panel, body, form, trail, scope } = submission;
  // The render gate first: a user who may not see the page gets the same 404 whatever they
  // send, and none of their values reaches a validator.
  const rendered = await refresh(submission);
  if (!rendered) throw new RouteError('not_found', 'the page does not render for this user');
  const { values, cleared } = checkSubmission(form, body.values, rendered.data, {
    slot: scope.slotContext,
    now: rendered.now,
  });
  const resolved = panel.forms?.[form.id];
  const store = checked.store;
  if (!store) throw new RouteError('unavailable', 'storage is not configured', 'error');

  let collection: string;
  let id: string;
  let written: { readonly version: number | undefined; readonly replayed: boolean };
  if (resolved?.createRecord) {
    if (body.expectedVersion !== undefined) {
      throw new RouteError('bad_request', 'expectedVersion on a form that creates a record');
    }
    ({ collection } = resolved.createRecord);
    const access = pageAccess(checked, collection);
    // `set` comes from the runtime's substitution of the page's route context, never the body.
    const record: JsonObject = { ...values };
    for (const [field, value] of Object.entries(resolved.createRecord.set)) {
      if (value !== undefined) record[field] = value;
    }
    const anchor = record[access.anchor];
    if (typeof anchor !== 'string') throw new RouteError('not_found', 'the create has no anchor');
    const records = store.collection(collection);
    try {
      await records.validate(record);
    } catch (error) {
      throw storageFailure(error, form);
    }
    await authorizeWrite(submission, collection, access, 'create', anchor);
    id = createdId(submission, collection);
    trail.record = { collection, id };
    written = await write(submission, records, id, record, null);
  } else if (resolved?.saveRecord) {
    ({ collection, id } = resolved.saveRecord);
    trail.record = { collection, id };
    const expected = body.expectedVersion;
    if (typeof expected !== 'number') {
      throw new RouteError('bad_request', 'expectedVersion (a number) is required to update');
    }
    const access = pageAccess(checked, collection);
    const records = store.collection(collection);
    const stored = await current(submission, records, id);
    if (!stored) throw new RouteError('not_found', 'the record does not exist');
    // The host decides on the stored anchor, never on one the browser or the runtime names.
    const anchor = anchorOf(stored, access.anchor);
    if (anchor === null) throw new RouteError('not_found', 'the record has no anchor');
    await authorizeWrite(submission, collection, access, 'update', anchor, id);
    const record: JsonObject = { ...stored.body, ...values };
    // An emptied optional date, amount or reference is removed; the schema refuses a required one.
    for (const name of cleared) delete record[name];
    try {
      await records.validate(record);
    } catch (error) {
      throw storageFailure(error, form);
    }
    written = await write(submission, records, id, record, expected);
  } else {
    throw new RouteError('not_found', 'the form writes no record');
  }

  deps.logger.info('eachform.page_submit.record_written', {
    traceId: scope.traceId,
    ...actorFields(trail),
    feature: panel.feature,
    page: panel.panelId,
    formId: form.id,
    collection,
    version: written.version,
    replayed: written.replayed,
  });
  trail.record = {
    collection,
    id,
    ...(written.version === undefined ? {} : { version: written.version }),
  };
  await auditSubmit(deps, trail, scope.traceId, written.replayed ? 'replayed' : 'written');
  return refresh(submission);
}

async function handle(
  deps: PageDependencies,
  request: Request,
  traceId: string,
  trail: SubmitTrail,
): Promise<Response> {
  const maxBodyBytes = Math.min(deps.options.maxBodyBytes ?? SUBMIT_BODY_BYTES, SUBMIT_BODY_BYTES);
  const bytes = await readBrowserPost(deps, request, maxBodyBytes);
  let body: PageSubmitRequest;
  try {
    body = parseDocument('page-submit-request', bytes);
  } catch (error) {
    if (error instanceof ProtocolError) throw new RouteError('bad_request', `body ${error.stage}`);
    throw error;
  }

  // Identity only from the session, before any name is looked up.
  const { trusted, host } = await authenticate(deps, request);
  trail.context = trusted;
  trail.idempotencyKey = body.idempotencyKey;
  if (deps.pageSurfaces.has(body.surface)) {
    trail.slot = body.surface;
    trail.page = body.slug;
  }
  const surface = lookUpSurface(deps, body.surface, body.pageContext);
  // The authoritative page: what the runtime resolves for this tenant now, admitted again.
  const page = await admitPage(
    deps,
    trusted,
    host,
    surface,
    body.slug,
    body.pageContext,
    traceId,
    request.signal,
  );
  const panel = page?.panel;
  if (!panel || panel.feature !== body.feature || panel.panelId !== body.pageId) {
    throw new RouteError('not_found', 'no such page for this actor');
  }
  trail.feature = panel.feature;
  trail.panelId = panel.panelId;

  const scope = pageScope(deps, surface, body.pageContext, trusted, host, traceId);
  let checked: CheckedPanel;
  try {
    checked = checkPanel(scope, panel);
  } catch (error) {
    logDrop(scope, panelFields(scope, panel, newDiagnosticId()), error);
    if (error instanceof PanelDrop && error.reason === 'storage_not_configured') {
      throw new RouteError('unavailable', 'storage is not configured', 'error');
    }
    throw new RouteError('not_found', 'the page fails the host checks');
  }
  // A board move (ADR-0038): the board by id, never a form.
  const { move } = body;
  if (move !== undefined) {
    const board = findBoard(panel.tree, body.formId);
    if (!board) throw new RouteError('not_found', 'no such board on the page');
    trail.trigger = { kind: 'board', id: board.id };
    const context = { deps, trail, scope, panel, checked, body: { ...body, move }, board };
    return runMove({
      ...context,
      refresh: () => refresh({ ...context, body, form: boardStandIn(board.id) }),
    });
  }
  const form = findForm(panel.tree.root, body.formId);
  if (!form) throw new RouteError('not_found', 'no such form on the page');
  trail.trigger = { kind: 'form', id: form.id };
  // Page forms write records and never trigger host actions (the runtime refuses others),
  // except through an action sequence (`steps`, ADR-0018).
  if (form.submit.thenAction !== undefined) {
    throw new RouteError('not_found', 'page forms cannot trigger actions');
  }
  if (form.submit.steps !== undefined) {
    const sequence = { deps, trail, scope, panel, checked, body, form };
    return runSequence({ ...sequence, refresh: () => refresh(sequence) });
  }

  const refreshed = await submit({ deps, trail, scope, panel, checked, body, form });
  const result = { panel: refreshed ?? null };
  try {
    validateValue('submit-response', result);
  } catch (error) {
    throw new RouteError('internal', `submit-response invalid: ${describeError(error)}`, 'error');
  }
  deps.logger.info('eachform.page_submit.succeeded', {
    traceId,
    surface: surface.name,
    feature: panel.feature,
    page: panel.panelId,
    formId: form.id,
    refreshed: refreshed !== undefined,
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
 * The page submit route handler. Never throws: failures are `application/problem+json`
 * (protocol `submit-problem`) with a stable `code`, the `traceId` and, for server-side failures,
 * a `diagnosticId`.
 */
export async function handlePageSubmitRequest(
  deps: PageDependencies,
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
    deps.logger[routeError.level]('eachform.page_submit.request_failed', {
      traceId,
      diagnosticId,
      ...actorFields(trail),
      code: routeError.code,
      detail: routeError.log,
    });
    await auditSubmit(deps, trail, traceId, 'refused', routeError.code);
    let extra: Readonly<Record<string, unknown>> = {};
    if (routeError instanceof Conflict || routeError instanceof Refused) extra = routeError.extra;
    else if (routeError instanceof InvalidValues && routeError.errors.length > 0) {
      extra = { errors: routeError.errors.slice(0, 32) };
    }
    return problem(routeError.code, traceId, diagnosticId, extra, routeError.said);
  }
}

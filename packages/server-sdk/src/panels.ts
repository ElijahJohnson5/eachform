/**
 * Turning an authenticated `slot-resolution` panel into a `slot-response` panel, shared by the
 * slot route and the submit route (which refreshes the panel it wrote to).
 *
 * Per panel, before any host code runs ({@link checkPanel}): every resource is in the slot's
 * resource allowlist and registered; every action a form or button names is in the slot's
 * action allowlist and registered; every collection a record source or form uses is declared
 * by the feature (`panel.collections`) with a usable schema, storage is configured, a saving
 * form's fields fit its collection, and its record id is a valid id. Then, bounded (per-request
 * budget, concurrency limit, per-call deadline): resources run `authorize` then `resolve`, and
 * record sources and form targets are read from feature storage scoped to (app, environment,
 * **trusted tenant**, **the panel's feature**, collection, id). Any failure drops the whole
 * panel; the browser never gets partial data.
 */

import { Limiter, withTimeout } from './async.ts';
import { Authorized } from './authorized.ts';
import {
  DEFAULT_MAX_CONCURRENT_RESOURCE_CALLS,
  DEFAULT_MAX_RESOURCE_CALLS,
} from './browser-route.ts';
import type { SlotHandlerDependencies } from './browser-route.ts';
import { CollectionSchemaError, compileCollection, schemaTypes } from './collection-schema.ts';
import type { CompiledCollection } from './collection-schema.ts';
import { newDiagnosticId } from './context.ts';
import type { TrustedContext } from './context.ts';
import type { RecordScope, StoredRecord } from './feature-store.ts';
import { NotJsonError, isJsonObject, toJsonData } from './json-data.ts';
import type { JsonObject, JsonValue } from './json-data.ts';
import { describeError } from './logger.ts';
import type { LogFields } from './logger.ts';
import { FIELD_TYPES, RECORD_ID, childNodes } from './phase2-draft.ts';
import type {
  ButtonNode,
  DraftResolvedPanel,
  DraftSlotPanel,
  FieldNode,
  FormNode,
  FormState,
  ResourceDataRequest,
} from './phase2-draft.ts';
import type { RegisteredSlot } from './registry.ts';

export type DropReason =
  | 'unknown_resource'
  | 'resource_not_allowed_in_slot'
  | 'invalid_resource_input'
  | 'unauthorized'
  | 'not_found'
  | 'authorize_failed'
  | 'resolve_failed'
  | 'resource_timeout'
  | 'invalid_resource_output'
  | 'resource_budget_exceeded'
  | 'unknown_action'
  | 'action_not_allowed_in_slot'
  | 'storage_not_configured'
  | 'collection_not_declared'
  | 'invalid_collection_schema'
  | 'form_schema_mismatch'
  | 'invalid_record_id'
  | 'record_read_failed'
  | 'record_timeout'
  | 'invalid_record';

interface DropSubject {
  readonly resource?: string;
  readonly action?: string;
  readonly collection?: string;
  readonly detail?: string;
}

export class PanelDrop extends Error {
  readonly reason: DropReason;
  readonly subject: DropSubject;

  constructor(reason: DropReason, subject: DropSubject = {}) {
    super(reason);
    this.reason = reason;
    this.subject = subject;
  }
}

export interface PanelScope {
  readonly deps: SlotHandlerDependencies;
  readonly slot: RegisteredSlot;
  /** Validated against the slot's context schema; the runtime resolved with the same value. */
  readonly slotContext: Readonly<Record<string, unknown>>;
  readonly context: TrustedContext;
  /** The host's own object from `resolveContext`; only ever passed to host code. */
  readonly host: unknown;
  readonly traceId: string;
  readonly resourceTimeoutMs: number;
}

// --- Trees and expressions ----------------------------------------------------------------------

type Loose = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Visits every node of a (validated) tree depth-first, with the form it sits in. */
export function walkTree(
  root: unknown,
  visit: (node: Loose, form: FormNode | undefined) => void,
): void {
  const go = (node: unknown, form: FormNode | undefined): void => {
    if (!isObject(node)) return;
    visit(node, form);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- schema-validated form node
    const inner = node['type'] === 'form' ? (node as unknown as FormNode) : form;
    for (const child of childNodes(node)) go(child, inner);
  };
  go(root, undefined);
}

/** The form or button with `id` in a validated tree. */
export function findTrigger(
  root: unknown,
  kind: 'form' | 'button',
  id: string,
): FormNode | ButtonNode | undefined {
  let found: Loose | undefined;
  walkTree(root, (node) => {
    if (found === undefined && node['type'] === kind && node['id'] === id) found = node;
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- schema-validated node
  return found as unknown as FormNode | ButtonNode | undefined;
}

/** The field nodes of a form, in document order. */
export function formFields(form: FormNode): FieldNode[] {
  const fields: FieldNode[] = [];
  walkTree(form, (node) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- schema-validated field node
    if (FIELD_TYPES.has(String(node['type']))) fields.push(node as unknown as FieldNode);
  });
  return fields;
}

/**
 * Evaluates a literal or `{ bind: 'root.a.b' }` against `sources` (`slot`, `data`, `form`): own
 * members only, a missing value is `null`, as the renderer does.
 */
export function evaluate(
  expression: unknown,
  sources: Readonly<Record<string, unknown>>,
): JsonValue {
  if (!isObject(expression)) {
    return typeof expression === 'string' ||
      typeof expression === 'number' ||
      typeof expression === 'boolean'
      ? expression
      : null;
  }
  const path = expression['bind'];
  if (typeof path !== 'string') return null;
  const [root = '', ...segments] = path.split('.');
  let current: unknown = Object.hasOwn(sources, root) ? sources[root] : undefined;
  for (const segment of segments) {
    if (!isObject(current) || !Object.hasOwn(current, segment)) return null;
    current = current[segment];
  }
  try {
    return current === undefined ? null : toJsonData(current);
  } catch {
    return null;
  }
}

// --- Checks -------------------------------------------------------------------------------------

/** Which schema types a field kind can hold. */
function fieldTypes(field: FieldNode): readonly string[] {
  if (field.type === 'checkbox') return ['boolean'];
  if (field.type === 'input' && field.inputType === 'number') return ['number', 'integer'];
  return ['string'];
}

/** A saving form's fields must exist in the record schema with a compatible type and cover `required`. */
function checkFormFields(form: FormNode, collectionName: string, collection: CompiledCollection) {
  const names = new Set<string>();
  for (const field of formFields(form)) {
    names.add(field.name);
    const property = collection.properties.get(field.name);
    const mismatch = (detail: string) =>
      new PanelDrop('form_schema_mismatch', { collection: collectionName, detail });
    if (!property) throw mismatch(`field ${field.name} is not in the record schema`);
    const types = schemaTypes(property);
    if (types.length > 0 && !types.some((type) => fieldTypes(field).includes(type))) {
      throw mismatch(`field ${field.name} has an incompatible type`);
    }
  }
  const missing = collection.required.filter((name) => !names.has(name));
  if (missing.length > 0) {
    throw new PanelDrop('form_schema_mismatch', {
      collection: collectionName,
      detail: `required ${missing.join(', ')} not covered by form ${form.id}`,
    });
  }
}

interface ResourceEntry {
  readonly kind: 'resource';
  readonly key: string;
  readonly call: ResourceDataRequest;
}

interface RecordEntry {
  readonly kind: 'record';
  readonly key: string;
  readonly collection: string;
  readonly id: string | null;
}

/** A form that saves a record, with its target id (evaluated from the slot context). */
export interface FormTarget {
  readonly form: FormNode;
  readonly collection: string;
  readonly id: string;
}

export interface CheckedPanel {
  readonly entries: readonly (ResourceEntry | RecordEntry)[];
  readonly formTargets: readonly FormTarget[];
  readonly collections: ReadonlyMap<string, CompiledCollection>;
}

/**
 * Every host-side check on a panel's references, before any host code or storage call.
 *
 * @throws {PanelDrop}
 */
export function checkPanel(scope: PanelScope, panel: DraftResolvedPanel): CheckedPanel {
  const { deps, slot } = scope;
  const collections = new Map<string, CompiledCollection>();
  const collection = (name: string): CompiledCollection => {
    const known = collections.get(name);
    if (known) return known;
    if (!deps.records) throw new PanelDrop('storage_not_configured', { collection: name });
    const declared = panel.collections;
    const declaration =
      declared !== undefined && Object.hasOwn(declared, name) ? declared[name] : undefined;
    if (!declaration) throw new PanelDrop('collection_not_declared', { collection: name });
    let compiled: CompiledCollection;
    try {
      compiled = compileCollection(declaration);
    } catch (error) {
      if (!(error instanceof CollectionSchemaError)) throw error;
      throw new PanelDrop('invalid_collection_schema', { collection: name, detail: error.message });
    }
    collections.set(name, compiled);
    return compiled;
  };
  const action = (name: string): void => {
    // The host decides what a slot may trigger, whatever the runtime asks for.
    if (!slot.actions.has(name))
      throw new PanelDrop('action_not_allowed_in_slot', { action: name });
    if (!deps.actions?.has(name)) throw new PanelDrop('unknown_action', { action: name });
  };

  const entries: (ResourceEntry | RecordEntry)[] = [];
  for (const [key, call] of Object.entries(panel.data)) {
    // Parsed JSON never holds `undefined`; the index signature only allows it.
    if (call === undefined) throw new Error(`data.${key} is undefined`);
    if ('record' in call) {
      collection(call.record.collection);
      entries.push({ kind: 'record', key, collection: call.record.collection, id: call.record.id });
      continue;
    }
    if (!slot.resources.has(call.resource)) {
      throw new PanelDrop('resource_not_allowed_in_slot', { resource: call.resource });
    }
    if (!deps.resources.has(call.resource)) {
      throw new PanelDrop('unknown_resource', { resource: call.resource });
    }
    entries.push({ kind: 'resource', key, call });
  }

  const formTargets: FormTarget[] = [];
  walkTree(panel.tree.root, (node) => {
    if (node['type'] === 'button') action(String(node['action']));
    if (node['type'] !== 'form') return;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- schema-validated form node
    const form = node as unknown as FormNode;
    const { saveRecord, thenAction } = form.submit;
    if (thenAction) action(thenAction.name);
    if (!saveRecord) return;
    const compiled = collection(saveRecord.collection);
    checkFormFields(form, saveRecord.collection, compiled);
    const id = evaluate(saveRecord.id, { slot: scope.slotContext });
    if (typeof id !== 'string' || !RECORD_ID.test(id)) {
      throw new PanelDrop('invalid_record_id', { collection: saveRecord.collection });
    }
    formTargets.push({ form, collection: saveRecord.collection, id });
  });
  return { entries, formTargets, collections };
}

// --- Running ------------------------------------------------------------------------------------

async function callResource(
  scope: PanelScope,
  feature: string,
  name: string,
  input: Readonly<Record<string, unknown>>,
): Promise<JsonObject> {
  const resource = scope.deps.resources.get(name);
  if (!resource) throw new PanelDrop('unknown_resource', { resource: name });
  const problems = resource.input.check(input);
  if (problems) {
    throw new PanelDrop('invalid_resource_input', { resource: name, detail: problems.join('; ') });
  }

  const value = await withTimeout(
    scope.resourceTimeoutMs,
    async (signal) => {
      const args = {
        tenantId: scope.context.tenantId,
        actor: scope.context.actor,
        context: scope.context,
        host: scope.host,
        input,
        feature,
        slot: scope.slot.name,
        traceId: scope.traceId,
        signal,
      };
      let allowed: unknown;
      try {
        allowed = await resource.authorize(args);
      } catch (error) {
        throw new PanelDrop('authorize_failed', {
          resource: name,
          detail: error instanceof Error ? error.name : typeof error,
        });
      }
      // Exactly `true`, or a grant made by `authorized(value)`; nothing else allows.
      if (allowed !== true && !Authorized.is(allowed)) {
        throw new PanelDrop('unauthorized', { resource: name });
      }
      const granted = allowed === true ? undefined : allowed.value;
      try {
        return await resource.resolve({ ...args, authorized: granted });
      } catch (error) {
        throw new PanelDrop('resolve_failed', {
          resource: name,
          detail: error instanceof Error ? error.name : typeof error,
        });
      }
    },
    () => new PanelDrop('resource_timeout', { resource: name }),
  );

  // `resolve` found nothing (e.g. the record disappeared after `authorize`): no panel.
  if (value === null || value === undefined) throw new PanelDrop('not_found', { resource: name });
  let output: JsonValue;
  try {
    output = toJsonData(value);
  } catch (error) {
    const detail = error instanceof NotJsonError ? error.message : 'not JSON';
    throw new PanelDrop('invalid_resource_output', { resource: name, detail });
  }
  // slot-response carries one JSON object per resource data key.
  if (!isJsonObject(output)) {
    throw new PanelDrop('invalid_resource_output', { resource: name, detail: 'not an object' });
  }
  const outputProblems = resource.output.check(output);
  if (outputProblems) {
    throw new PanelDrop('invalid_resource_output', {
      resource: name,
      detail: outputProblems.join('; '),
    });
  }
  return output;
}

/** Host calls and record reads one request may still make. */
export interface CallBudget {
  remaining: number;
}

/** A panel whose references passed every check and fit the budget, ready to run. */
export interface PanelPlan {
  readonly panel: DraftResolvedPanel;
  readonly fields: LogFields;
  readonly diagnosticId: string;
  readonly checked: CheckedPanel;
  /** Form targets that are not also a record source of the panel (each one more read). */
  readonly extraReads: number;
}

export function logDrop(scope: PanelScope, fields: LogFields, error: unknown): undefined {
  if (error instanceof PanelDrop) {
    scope.deps.logger.warn('adaptive.slot.panel_dropped', {
      ...fields,
      reason: error.reason,
      ...error.subject,
    });
  } else {
    scope.deps.logger.error('adaptive.slot.panel_dropped', {
      ...fields,
      reason: 'internal_error',
      detail: describeError(error),
    });
  }
  return undefined;
}

function readKey(collection: string, id: string): string {
  return `${collection}\u0000${id}`;
}

export function panelFields(
  scope: PanelScope,
  panel: DraftResolvedPanel,
  diagnosticId: string,
): LogFields {
  return {
    traceId: scope.traceId,
    diagnosticId,
    slot: scope.slot.name,
    feature: panel.feature,
    panelId: panel.panelId,
  };
}

/**
 * Checks a panel ({@link checkPanel}) and reserves its calls from the request budget (panels in
 * resolution order; a panel that does not fit is dropped whole). Synchronous, so the budget is
 * spent in a deterministic order.
 */
export function planPanel(
  scope: PanelScope,
  panel: DraftResolvedPanel,
  budget: CallBudget,
): PanelPlan | undefined {
  const diagnosticId = newDiagnosticId();
  const fields = panelFields(scope, panel, diagnosticId);
  try {
    const checked = checkPanel(scope, panel);
    const sourced = new Set(
      checked.entries.flatMap((entry) =>
        entry.kind === 'record' && entry.id !== null ? [readKey(entry.collection, entry.id)] : [],
      ),
    );
    const extraReads = new Set(
      checked.formTargets
        .map((target) => readKey(target.collection, target.id))
        .filter((key) => !sourced.has(key)),
    ).size;
    const calls = checked.entries.length + extraReads;
    if (calls > budget.remaining) {
      throw new PanelDrop('resource_budget_exceeded', {
        detail: `${calls} calls, ${budget.remaining} left in this request`,
      });
    }
    budget.remaining -= calls;
    return { panel, fields, diagnosticId, checked, extraReads };
  } catch (error) {
    return logDrop(scope, fields, error);
  }
}

/**
 * Runs a planned panel's resource calls and record reads through the request's limiter. Any
 * failing call drops the whole panel (the browser never receives partial data), and its calls
 * that have not started yet are skipped.
 */
export async function runPanel(
  scope: PanelScope,
  limiter: Limiter,
  plan: PanelPlan,
): Promise<DraftSlotPanel | undefined> {
  const { panel, fields, diagnosticId, checked } = plan;
  const { records } = scope.deps;
  const recordScope: RecordScope = {
    appId: scope.deps.appId,
    environment: scope.deps.environment,
    tenantId: scope.context.tenantId,
    feature: panel.feature,
  };
  let dropped = false;
  const limited = <T>(work: () => Promise<T>): Promise<T> =>
    limiter.run(async () => {
      // Promise.all already rejected with the first failure; this is never logged.
      if (dropped) throw new PanelDrop('resolve_failed', { detail: 'panel dropped' });
      try {
        return await work();
      } catch (error) {
        // Set before the limiter hands this slot to the next queued call.
        dropped = true;
        throw error;
      }
    });
  const reads = new Map<string, Promise<StoredRecord | null>>();
  const read = (collection: string, id: string): Promise<StoredRecord | null> => {
    const key = readKey(collection, id);
    const pending = reads.get(key);
    if (pending) return pending;
    const started = limited(async () => {
      if (!records) throw new PanelDrop('storage_not_configured', { collection });
      let record: StoredRecord | null;
      try {
        record = await withTimeout(
          scope.resourceTimeoutMs,
          async () => records.get(recordScope, collection, id),
          () => new PanelDrop('record_timeout', { collection }),
        );
      } catch (error) {
        if (error instanceof PanelDrop) throw error;
        throw new PanelDrop('record_read_failed', { collection, detail: describeError(error) });
      }
      const compiled = checked.collections.get(collection);
      const problems = record && compiled ? compiled.check(record.value) : undefined;
      if (problems) {
        throw new PanelDrop('invalid_record', { collection, detail: problems.join('; ') });
      }
      return record;
    });
    reads.set(key, started);
    return started;
  };

  try {
    const [values, forms] = await Promise.all([
      Promise.all(
        checked.entries.map(async (entry) => {
          if (entry.kind === 'resource') {
            const output = await limited(() =>
              callResource(scope, panel.feature, entry.call.resource, entry.call.input),
            );
            return [entry.key, output] as const;
          }
          if (entry.id === null) return [entry.key, null] as const; // a missing record binds as null
          const record = await read(entry.collection, entry.id);
          return [entry.key, record ? record.value : null] as const;
        }),
      ),
      Promise.all(
        checked.formTargets.map(async (target) => {
          const record = await read(target.collection, target.id);
          const state: FormState = { expectedVersion: record ? record.version : null };
          return [target.form.id, state] as const;
        }),
      ),
    ]);
    scope.deps.logger.info('adaptive.slot.panel_served', fields);
    return {
      feature: panel.feature,
      panelId: panel.panelId,
      diagnosticId,
      tree: panel.tree,
      data: Object.fromEntries(values),
      ...(forms.length > 0 ? { forms: Object.fromEntries(forms) } : {}),
    };
  } catch (error) {
    return logDrop(scope, fields, error);
  }
}

/** Plans and runs panels with the route's bounded fan-out. */
export async function resolvePanels(
  scope: PanelScope,
  panels: readonly DraftResolvedPanel[],
): Promise<DraftSlotPanel[]> {
  const { options } = scope.deps;
  // At most `maxResourceCallsPerRequest` host calls and record reads per browser request (whole
  // panels, in resolution order), at most `maxConcurrentResourceCalls` at once.
  const budget: CallBudget = {
    remaining: options.maxResourceCallsPerRequest ?? DEFAULT_MAX_RESOURCE_CALLS,
  };
  const plans = panels.map((panel) => planPanel(scope, panel, budget));
  const limiter = new Limiter(
    options.maxConcurrentResourceCalls ?? DEFAULT_MAX_CONCURRENT_RESOURCE_CALLS,
  );
  const resolved = await Promise.all(
    plans.map(async (plan) => (plan ? runPanel(scope, limiter, plan) : undefined)),
  );
  return resolved.filter((panel): panel is DraftSlotPanel => panel !== undefined);
}

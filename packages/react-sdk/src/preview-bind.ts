// What both page previews share (`preview-pages.ts` on synthetic data, `preview-live.ts` on live
// reads): bindings resolved against the page context and data, the form a submission names, and
// a form submit applied to an in-memory copy. A submit never leaves the browser: record writes
// change the copy, transitions change one field of it, and host actions are dry runs reported to
// `onAction`.

import type { SubmitOutcome } from './client-types.ts';
import type { JsonObject, JsonValue } from './json.ts';
import type { UiNode, ValidPanel } from './protocol.ts';
import { isJsonValue } from './validate-primitives.ts';

/** One record of a preview (`feature-record`). */
export interface PreviewRecord {
  readonly id: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
  readonly body: JsonObject;
}

/** A write a form or a board move would have made, applied to the preview copy only. */
export interface PreviewWrite {
  readonly kind: 'create' | 'save' | 'move';
  readonly collection: string;
  readonly id: string;
  readonly values: JsonObject;
  /** For a board move (ADR-0038): the card's title and the column it went to. */
  readonly title?: string;
  readonly column?: string;
}

/** A host action a form would have run (a step of its sequence); never run in a preview. */
export interface PreviewAction {
  /** The action's name, e.g. `jobs.addInternalNote`. */
  readonly action: string;
  /** Its input as the step would have built it. */
  readonly input: JsonObject;
  /** Words for input fields the form asked for (the control's label), by input field. */
  readonly labels: Readonly<Record<string, string>>;
}

/** The status line a form shows after a preview submit, instead of "Saved.". */
export const PREVIEW_SAVED: string = 'Preview only: nothing was saved.';

export const PREVIEW_IDEMPOTENCY_KEY: string = 'f'.repeat(32);
export const PREVIEW_ACTOR: string = 'preview';

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What `slot.*`, `data.*` and `form.*` bindings read. */
export interface PreviewScope {
  readonly slot: JsonObject;
  readonly data?: Readonly<Record<string, JsonValue>>;
  readonly form?: JsonObject;
}

function lookup(root: unknown, path: readonly string[]): JsonValue {
  let value: unknown = root;
  for (const key of path) {
    if (!isObject(value) || !Object.hasOwn(value, key)) return null;
    value = value[key];
  }
  return isJsonValue(value) ? value : null;
}

/** A literal, or a `{ bind }` binding resolved against the page context, data or form. */
export function resolveValue(value: unknown, scope: PreviewScope): JsonValue {
  if (isObject(value) && typeof value['bind'] === 'string') {
    const [root, ...path] = value['bind'].split('.');
    if (root === 'slot') return lookup(scope.slot, path);
    if (root === 'data') return lookup(scope.data ?? {}, path);
    if (root === 'form') return lookup(scope.form ?? {}, path);
    return null;
  }
  return isJsonValue(value) ? value : null;
}

export function resolveObject(value: unknown, scope: PreviewScope): JsonObject {
  if (!isObject(value)) return {};
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, resolveValue(item, scope)]),
  );
}

function childrenOf(node: UiNode): readonly UiNode[] {
  if (node.type === 'stack' || node.type === 'form') return node.children;
  if (node.type === 'when') return node.else === undefined ? [node.then] : [node.then, node.else];
  if (node.type === 'list') return [node.item];
  return [];
}

export function findForm(node: UiNode, id: string): UiNode | null {
  if (node.type === 'form' && node.id === id) return node;
  for (const child of childrenOf(node)) {
    const found = findForm(child, id);
    if (found) return found;
  }
  return null;
}

/** The labels of a form's controls by field name. */
function controlLabels(node: UiNode, out: Record<string, string> = {}): Record<string, string> {
  if (node.type === 'input' || node.type === 'select' || node.type === 'checkbox') {
    if (typeof node.label === 'string') out[node.name] = node.label;
  }
  for (const child of childrenOf(node)) controlLabels(child, out);
  return out;
}

/** Writes a preview submit makes to its in-memory copy. */
export interface PreviewWriter {
  /** The record after `values` were merged into it, or `undefined` when it is not there. */
  save(collection: string, id: string, values: JsonObject): PreviewRecord | undefined;
  create(collection: string, body: JsonObject): PreviewRecord;
}

export function rejected(detail: string): SubmitOutcome {
  return {
    kind: 'rejected',
    idempotencyKey: PREVIEW_IDEMPOTENCY_KEY,
    problem: { status: 404, detail, fieldErrors: [], reasons: [] },
  };
}

/** The collection a record data key of the tree reads, if it is one. */
function recordCollection(panel: ValidPanel, key: string): string | undefined {
  const source = panel.tree.data[key];
  return source !== undefined && 'record' in source ? source.record.collection : undefined;
}

/**
 * `body` with `values` written over it, a field submitted as `null` (an emptied date, amount or
 * reference, ADR-0035) removed, as the host SDK saves a record.
 */
export function mergedBody(body: JsonObject, values: JsonObject): JsonObject {
  return Object.fromEntries(
    Object.entries({ ...body, ...values }).filter(([, value]) => value !== null),
  );
}

/**
 * Applies a form submit to the preview copy: a record save or create, or the form's steps in
 * order (a transition changes one field of its record; a host action is reported, never run).
 * Returns the refusal to show, or `null` when the submit was applied.
 */
export function applyPreviewSubmit(
  panel: ValidPanel,
  formId: string,
  pageContext: JsonObject,
  values: JsonObject,
  writer: PreviewWriter,
  report: {
    readonly onWrite?: ((write: PreviewWrite) => void) | undefined;
    readonly onAction?: ((action: PreviewAction) => void) | undefined;
  },
): SubmitOutcome | null {
  const form = findForm(panel.tree.root, formId);
  if (!form || form.type !== 'form') return rejected('Not part of this preview.');
  const scope: PreviewScope = { slot: pageContext, data: panel.data, form: values };
  const { saveRecord: save, createRecord: create, steps } = form.submit;
  if (save !== undefined) {
    const id = resolveValue(save.id, scope);
    const saved = typeof id === 'string' ? writer.save(save.collection, id, values) : undefined;
    if (!saved) return rejected('The record is not in this preview.');
    report.onWrite?.({ kind: 'save', collection: save.collection, id: saved.id, values });
  } else if (create !== undefined) {
    const set = resolveObject(create.set, scope);
    const created = writer.create(create.collection, mergedBody(values, set));
    report.onWrite?.({
      kind: 'create',
      collection: create.collection,
      id: created.id,
      values: created.body,
    });
  }
  const labels = controlLabels(form);
  for (const step of steps ?? []) {
    if ('transition' in step) {
      const { record, field, from, to } = step.transition;
      const collection = recordCollection(panel, record);
      const current = panel.data[record];
      const id = isObject(current) ? current['id'] : undefined;
      const body = isObject(current) && isObject(current['body']) ? current['body'] : {};
      const value = body[field];
      if (typeof value !== 'string' || !from.includes(value)) {
        return rejected('The record has moved on since the page loaded.');
      }
      const saved =
        collection !== undefined && typeof id === 'string'
          ? writer.save(collection, id, { [field]: to })
          : undefined;
      if (!saved || collection === undefined) {
        return rejected('The record is not in this preview.');
      }
      report.onWrite?.({ kind: 'save', collection, id: saved.id, values: { [field]: to } });
    } else {
      const input = resolveObject(step.action.input, scope);
      const inputLabels: Record<string, string> = {};
      for (const [name, value] of Object.entries(step.action.input)) {
        if (!isObject(value) || typeof value['bind'] !== 'string') continue;
        const [root, field] = value['bind'].split('.');
        const label = root === 'form' && field !== undefined ? labels[field] : undefined;
        if (label !== undefined) inputLabels[name] = label;
      }
      report.onAction?.({ action: step.action.name, input, labels: inputLabels });
    }
  }
  return null;
}

/** A record as panel data (`feature-record`). */
export function recordData(record: PreviewRecord): JsonObject {
  const { id, version, createdAt, updatedAt, updatedBy, body } = record;
  return { id, version, createdAt, updatedAt, updatedBy, body };
}

/** `jobs.addInternalNote` → `Add internal note`. */
export function actionTitle(action: string): string {
  const name = action.split('.').at(-1) ?? action;
  const words = name.replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** `jobId` → `job ID`, `dueBack` → `due back`. */
function fieldWords(name: string): string {
  return name
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replaceAll('_', ' ')
    .toLowerCase()
    .replace(/\bid$/, 'ID');
}

function valueText(value: JsonValue): string {
  if (typeof value === 'string') return `“${value.length > 80 ? `${value.slice(0, 79)}…` : value}”`;
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (value === null) return 'nothing';
  return typeof value === 'number' ? String(value) : 'a value';
}

function list(parts: readonly string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1) ?? ''}`;
}

/** "Would run Add internal note with Note “Ladder needed” and job ID “J-1001”." */
export function describePreviewAction(action: PreviewAction): string {
  const parts = Object.entries(action.input).map(
    ([name, value]) => `${action.labels[name] ?? fieldWords(name)} ${valueText(value)}`,
  );
  const title = actionTitle(action.action);
  return parts.length === 0 ? `Would run ${title}.` : `Would run ${title} with ${list(parts)}.`;
}

/** `toolLoans` → `tool loans`. */
export function collectionWords(collection: string): string {
  return fieldWords(collection);
}

/**
 * "Would add “Drill” to tool loans." / "Would save a record in tool loans." / "Would move
 * “Leaking tap” to Done."
 */
export function describePreviewWrite(write: PreviewWrite): string {
  if (write.kind === 'move') {
    return `Would move ${valueText(write.title ?? 'a card')} to ${write.column ?? 'another column'}.`;
  }
  const named = Object.values(write.values).find(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  const what = named === undefined ? 'a record' : valueText(named);
  const where = collectionWords(write.collection);
  return write.kind === 'create'
    ? `Would add ${what} to ${where}.`
    : `Would save ${what} in ${where}.`;
}

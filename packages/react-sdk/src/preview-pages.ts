/**
 * A preview of a feature's pages against pinned synthetic data, with the production page
 * renderer (`EachformPage`) and a **simulated** browser client (ADR-0020). Nothing here touches
 * the network, host storage or host actions: record sources, queries and resources answer from
 * an in-memory copy of the fixtures, and a form save or create changes only that copy (and is
 * reported to `onWrite`), so the page shows what a user would see next. Close the preview and
 * the copy is gone.
 *
 * A separate entry point (`@eachform/react/preview`), so slot and page hosts do not bundle it.
 *
 * It shows what the revision's pages do, not who may use them: the host decides access on every
 * real request. Use {@link previewAudience} for the page-level audience the revision declares.
 */

import type { EachformBrowserClient, PageFormSubmission, SubmitOutcome } from './client-types.ts';
import type { JsonObject, JsonValue } from './json.ts';
import type { UiNode, ValidPanel } from './protocol.ts';
import { isJsonValue } from './validate-primitives.ts';
import { validatePanel } from './validate.ts';

/** One record of a fixture collection (`feature-record`). */
export interface PreviewRecord {
  readonly id: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
  readonly body: JsonObject;
}

/** One page of the revision, as the control plane's preview package lists it. */
export interface PreviewPageSpec {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly audience?: readonly string[] | null;
  /** The page's UI tree (validated by `EachformPage` before anything renders). */
  readonly tree: unknown;
}

/** A sample user the preview shows a page for. */
export interface PreviewSample {
  readonly id: string;
  readonly label: string;
  readonly roles: readonly string[];
  /** A user of another organization (another tenant): sees nothing of this one. */
  readonly otherOrganization?: boolean;
}

/** A write a form would have made, applied to the preview copy only. */
export interface PreviewWrite {
  readonly kind: 'create' | 'save';
  readonly collection: string;
  readonly id: string;
  readonly values: JsonObject;
}

const PREVIEW_DIAGNOSTIC_ID = '0'.repeat(32);
const IDEMPOTENCY_KEY = 'f'.repeat(32);
const PREVIEW_ACTOR = 'preview';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An in-memory copy of the fixture records; writes never leave it. */
export class PreviewRecordStore {
  readonly #records = new Map<string, PreviewRecord[]>();
  #created = 0;

  constructor(records: Readonly<Record<string, readonly PreviewRecord[]>>) {
    for (const [collection, list] of Object.entries(records)) {
      this.#records.set(
        collection,
        list.map((record) => structuredClone(record)),
      );
    }
  }

  list(collection: string): readonly PreviewRecord[] {
    return this.#records.get(collection) ?? [];
  }

  get(collection: string, id: string): PreviewRecord | undefined {
    return this.list(collection).find((record) => record.id === id);
  }

  save(collection: string, id: string, values: JsonObject): PreviewRecord | undefined {
    const list = this.#records.get(collection);
    const index = list?.findIndex((record) => record.id === id) ?? -1;
    const previous = list?.[index];
    if (!list || !previous) return undefined;
    const next: PreviewRecord = {
      ...previous,
      version: previous.version + 1,
      updatedAt: new Date().toISOString(),
      updatedBy: PREVIEW_ACTOR,
      body: { ...previous.body, ...values },
    };
    list[index] = next;
    return next;
  }

  create(collection: string, body: JsonObject): PreviewRecord {
    this.#created += 1;
    const now = new Date().toISOString();
    const record: PreviewRecord = {
      id: `preview-${this.#created}`,
      version: 1,
      createdAt: now,
      updatedAt: now,
      updatedBy: PREVIEW_ACTOR,
      body,
    };
    const list = this.#records.get(collection) ?? [];
    list.push(record);
    this.#records.set(collection, list);
    return record;
  }
}

interface Scope {
  readonly slot: JsonObject;
  readonly data?: Readonly<Record<string, JsonValue>>;
}

/** A record as panel data (`feature-record`). */
function recordData(record: PreviewRecord): JsonObject {
  const { id, version, createdAt, updatedAt, updatedBy, body } = record;
  return { id, version, createdAt, updatedAt, updatedBy, body };
}

function lookup(root: unknown, path: readonly string[]): JsonValue {
  let value: unknown = root;
  for (const key of path) {
    if (!isObject(value) || !Object.hasOwn(value, key)) return null;
    value = value[key];
  }
  return isJsonValue(value) ? value : null;
}

/** A literal, or a `{ bind }` binding resolved against the page context or data. */
function resolve(value: unknown, scope: Scope): JsonValue {
  if (isObject(value) && typeof value['bind'] === 'string') {
    const [root, ...path] = value['bind'].split('.');
    if (root === 'slot') return lookup(scope.slot, path);
    if (root === 'data') return lookup(scope.data ?? {}, path);
    return null;
  }
  return isJsonValue(value) ? value : null;
}

function resolveObject(value: unknown, scope: Scope): JsonObject {
  if (!isObject(value)) return {};
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, resolve(item, scope)]),
  );
}

/**
 * The page's panel against the store and fixture resources, or `null` when the page would not
 * render (a record it is about does not exist).
 */
export function previewPagePanel(
  feature: string,
  page: PreviewPageSpec,
  store: PreviewRecordStore,
  resources: Readonly<Record<string, JsonValue>>,
  pageContext: JsonObject,
): unknown {
  const tree = isObject(page.tree) ? page.tree : {};
  const sources = isObject(tree['data']) ? tree['data'] : {};
  const data: Record<string, JsonValue> = {};
  const scope: Scope = { slot: pageContext };
  for (const [key, source] of Object.entries(sources)) {
    if (!isObject(source)) continue;
    const record = source['record'];
    const query = source['query'];
    if (isObject(record) && typeof record['collection'] === 'string') {
      const id = resolve(record['id'], scope);
      const found = typeof id === 'string' ? store.get(record['collection'], id) : undefined;
      if (!found) return null;
      data[key] = recordData(found);
    } else if (isObject(query) && typeof query['collection'] === 'string') {
      const where = resolveObject(query['where'], scope);
      const limit = typeof query['limit'] === 'number' ? query['limit'] : 50;
      const matching = store
        .list(query['collection'])
        .filter((item) =>
          Object.entries(where).every(([field, value]) => item.body[field] === value),
        );
      data[key] = {
        items: matching.slice(0, limit).map(recordData),
        truncated: matching.length > limit,
      };
    } else if (typeof source['resource'] === 'string') {
      data[key] = resources[source['resource']] ?? null;
    }
  }
  return { feature, panelId: page.id, diagnosticId: PREVIEW_DIAGNOSTIC_ID, tree: page.tree, data };
}

function findForm(node: UiNode, id: string): UiNode | null {
  if (node.type === 'form' && node.id === id) return node;
  const children: readonly UiNode[] =
    node.type === 'stack' || node.type === 'form'
      ? node.children
      : node.type === 'when'
        ? node.else === undefined
          ? [node.then]
          : [node.then, node.else]
        : node.type === 'list'
          ? [node.item]
          : [];
  for (const child of children) {
    const found = findForm(child, id);
    if (found) return found;
  }
  return null;
}

export interface PreviewPageClientOptions {
  readonly feature: string;
  readonly pages: readonly PreviewPageSpec[];
  readonly store: PreviewRecordStore;
  readonly resources: Readonly<Record<string, JsonValue>>;
  /** Called with each write a form would have made (after the preview copy changed). */
  readonly onWrite?: (write: PreviewWrite) => void;
}

function rejected(detail: string): SubmitOutcome {
  return {
    kind: 'rejected',
    idempotencyKey: IDEMPOTENCY_KEY,
    problem: { status: 404, detail, fieldErrors: [], reasons: [] },
  };
}

/**
 * A browser client for `EachformPage` that answers from the preview store. It has no endpoint and
 * never calls `fetch`; slots are not part of a page preview.
 */
export function createPreviewPageClient(options: PreviewPageClientOptions): EachformBrowserClient {
  const pageOf = (slug: string): PreviewPageSpec | undefined =>
    options.pages.find((page) => page.slug === slug);
  const panelOf = (page: PreviewPageSpec, pageContext: JsonObject): ValidPanel | null => {
    const panel = previewPagePanel(
      options.feature,
      page,
      options.store,
      options.resources,
      pageContext,
    );
    if (panel === null) return null;
    const result = validatePanel(panel);
    return result.ok ? result.value : null;
  };

  return {
    fetchSlot() {
      return Promise.resolve({ panels: [] });
    },

    fetchPage(request) {
      const page = pageOf(request.slug);
      return Promise.resolve(page ? panelOf(page, request.pageContext) : null);
    },

    submitPageForm(submission: PageFormSubmission) {
      const page = pageOf(submission.slug);
      const panel = page ? panelOf(page, submission.pageContext) : null;
      const form = panel ? findForm(panel.tree.root, submission.formId) : null;
      if (!page || !panel || !form || form.type !== 'form') {
        return Promise.resolve(rejected('Not part of this preview.'));
      }
      const scope: Scope = { slot: submission.pageContext, data: panel.data };
      const save = form.submit.saveRecord;
      const create = form.submit.createRecord;
      let write: PreviewWrite | undefined;
      if (save !== undefined) {
        const id = resolve(save.id, scope);
        const saved =
          typeof id === 'string'
            ? options.store.save(save.collection, id, submission.values)
            : undefined;
        if (!saved) return Promise.resolve(rejected('The record is not in this preview.'));
        write = {
          kind: 'save',
          collection: save.collection,
          id: saved.id,
          values: submission.values,
        };
      } else if (create !== undefined) {
        const set = resolveObject(create.set, scope);
        const created = options.store.create(create.collection, { ...submission.values, ...set });
        write = {
          kind: 'create',
          collection: create.collection,
          id: created.id,
          values: created.body,
        };
      }
      if (write) options.onWrite?.(write);
      return Promise.resolve({
        kind: 'ok',
        panel: panelOf(page, submission.pageContext),
        idempotencyKey: IDEMPOTENCY_KEY,
      });
    },
  };
}

/**
 * Whether the revision's pages are for this sample user at all: another organization's users
 * never see this tenant's records, and a page's declared audience names the roles it is for.
 * The host still decides every real request; this only explains the example.
 */
export function previewAudience(
  page: PreviewPageSpec,
  sample: PreviewSample,
): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
  if (sample.otherOrganization) {
    return {
      allowed: false,
      reason: `${sample.label} works for another organization and sees nothing of yours.`,
    };
  }
  const audience = page.audience ?? [];
  if (audience.length > 0 && !audience.some((role) => sample.roles.includes(role))) {
    return {
      allowed: false,
      reason: `“${page.title}” is for ${audience.join(' and ')} users; ${sample.label} does not see it.`,
    };
  }
  return { allowed: true };
}

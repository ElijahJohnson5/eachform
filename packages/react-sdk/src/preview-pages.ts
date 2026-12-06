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

import { requestDay } from '@eachform/protocol/values';

import { aggregateData } from './aggregate.ts';
import type { EachformBrowserClient, PageFormSubmission } from './client-types.ts';
import type { JsonObject, JsonValue } from './json.ts';
import {
  PREVIEW_ACTOR,
  PREVIEW_IDEMPOTENCY_KEY,
  PREVIEW_SAVED,
  applyPreviewSubmit,
  isObject,
  mergedBody,
  recordData,
  rejected,
  resolveObject,
  resolveValue,
} from './preview-bind.ts';
import type { PreviewAction, PreviewRecord, PreviewScope, PreviewWrite } from './preview-bind.ts';
import { applyPreviewMove } from './preview-board.ts';
import { previewResource, resourceInput } from './preview-context.ts';
import { ordered, previewOrder } from './preview-order.ts';
import type { PreviewChoices } from './preview-order.ts';
import type { ValidPanel } from './protocol.ts';
import { run } from './validate-primitives.ts';
import { aggregate } from './validate-summary.ts';
import { validatePanel } from './validate.ts';

export {
  PREVIEW_SAVED,
  actionTitle,
  collectionWords,
  describePreviewAction,
  describePreviewWrite,
} from './preview-bind.ts';
export type { PreviewAction, PreviewRecord, PreviewWrite } from './preview-bind.ts';
export { createLivePreviewPageClient } from './preview-live.ts';
export { previewContextChoices, previewContextFor, previewResource } from './preview-context.ts';
export type { PreviewContextChoice, PreviewContextOption } from './preview-context.ts';
export type { PreviewChoices } from './preview-order.ts';
export type { LivePreviewPageClientOptions } from './preview-live.ts';

/** One page of the revision, as the control plane's preview package lists it. */
export interface PreviewPageSpec {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly audience?: readonly string[] | null;
  /** The id of the page it sits under (ADR-0039), if any. */
  readonly parent?: string | null;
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

const PREVIEW_DIAGNOSTIC_ID = '0'.repeat(32);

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
      body: mergedBody(previous.body, values),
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
  choices?: PreviewChoices,
): unknown {
  const tree = isObject(page.tree) ? page.tree : {};
  const sources = isObject(tree['data']) ? tree['data'] : {};
  const data: Record<string, JsonValue> = {};
  const scope: PreviewScope = { slot: pageContext };
  for (const [key, source] of Object.entries(sources)) {
    if (!isObject(source)) continue;
    const record = source['record'];
    const query = source['query'];
    if (isObject(record) && typeof record['collection'] === 'string') {
      const id = resolveValue(record['id'], scope);
      const found = typeof id === 'string' ? store.get(record['collection'], id) : undefined;
      if (!found) return null;
      data[key] = recordData(found);
    } else if (isObject(query) && typeof query['collection'] === 'string') {
      const where = resolveObject(query['where'], scope);
      const limit = typeof query['limit'] === 'number' ? query['limit'] : 50;
      const filtered = store
        .list(query['collection'])
        .filter((item) =>
          Object.entries(where).every(([field, value]) => item.body[field] === value),
        );
      if (query['aggregate'] !== undefined) {
        // The numbers over every matching fixture record, as the host would count them (the
        // preview has no scan cap); a malformed aggregate leaves the key empty, so the panel
        // fails validation like any bad tree.
        const measures = run(() => aggregate(query['aggregate'], ''));
        const bodies = filtered.map((item) => item.body);
        data[key] = measures.ok ? aggregateData(measures.value, bodies, false) : null;
        continue;
      }
      const matching = ordered(filtered, previewOrder(query, choices));
      data[key] = {
        items: matching.slice(0, limit).map(recordData),
        truncated: matching.length > limit,
      };
    } else if (typeof source['resource'] === 'string') {
      // Its own sample, else the matching item of a list sample (`jobs.get` from `jobs.list`).
      data[key] = previewResource(
        source['resource'],
        resourceInput(source, pageContext),
        resources,
      );
    }
  }
  // The request's day (ADR-0037) from this browser's clock and time zone: a preview only, where
  // the host SDK would compute it on its server from the trusted context.
  const now = requestDay(Date.now(), new Intl.DateTimeFormat().resolvedOptions().timeZone);
  return {
    feature,
    panelId: page.id,
    diagnosticId: PREVIEW_DIAGNOSTIC_ID,
    tree: page.tree,
    data,
    now,
  };
}

export interface PreviewPageClientOptions {
  readonly feature: string;
  readonly pages: readonly PreviewPageSpec[];
  readonly store: PreviewRecordStore;
  readonly resources: Readonly<Record<string, JsonValue>>;
  /** Choice fields' values in declared order, for lists ordered by one (ADR-0035). */
  readonly choices?: PreviewChoices;
  /** Called with each write a form would have made (after the preview copy changed). */
  readonly onWrite?: (write: PreviewWrite) => void;
  /** Called with each host action a form would have run (never run in a preview). */
  readonly onAction?: (action: PreviewAction) => void;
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
      options.choices,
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
      if (!page || !panel) return Promise.resolve(rejected('Not part of this preview.'));
      if (submission.move !== undefined) {
        const moved = applyPreviewMove(
          panel,
          submission.formId,
          submission.move,
          submission.pageContext,
          options.store,
          options.onWrite,
        );
        if ('refused' in moved) return Promise.resolve(moved.refused);
        return Promise.resolve({
          kind: 'ok',
          panel: panelOf(page, submission.pageContext),
          idempotencyKey: PREVIEW_IDEMPOTENCY_KEY,
          message: moved.moved,
        });
      }
      const refused = applyPreviewSubmit(
        panel,
        submission.formId,
        submission.pageContext,
        submission.values,
        options.store,
        { onWrite: options.onWrite, onAction: options.onAction },
      );
      if (refused) return Promise.resolve(refused);
      return Promise.resolve({
        kind: 'ok',
        panel: panelOf(page, submission.pageContext),
        idempotencyKey: PREVIEW_IDEMPOTENCY_KEY,
        message: PREVIEW_SAVED,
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

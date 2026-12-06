/**
 * A preview of a draft's pages on the organization's **live data, read only** (E4): the same
 * renderer and the same form behaviour as {@link createPreviewPageClient}, but each page's data
 * comes from `read` (the host's Studio relay, `preview/resolve`, which runs the host's own
 * resource `authorize` and `resolve` and record authorization as the signed-in admin). Nothing
 * here writes anywhere: a form save or create changes an in-memory **overlay** seeded from what
 * was read, a transition changes one field of it, and a host action is a dry run reported to
 * `onAction`. Close the preview and the overlay is gone; the live records never changed.
 *
 * In `@eachform/react/preview`, so slot and page hosts do not bundle it.
 */

import type {
  EachformBrowserClient,
  FetchSlotOptions,
  PageFormSubmission,
  PageRequest,
} from './client-types.ts';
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
import type { PreviewAction, PreviewRecord, PreviewWrite } from './preview-bind.ts';
import { applyPreviewMove } from './preview-board.ts';
import { ordered, previewOrder } from './preview-order.ts';
import type { PreviewChoices } from './preview-order.ts';
import type { ValidPanel } from './protocol.ts';
import { validatePanel } from './validate.ts';

export interface LivePreviewPageClientOptions {
  /**
   * One page of the draft with live data (tree and data), or `null` when the page does not
   * render for this person. Studio passes its relay's `preview/resolve`.
   */
  readonly read: (request: PageRequest, options: FetchSlotOptions) => Promise<ValidPanel | null>;
  /** Choice fields' values in declared order, for lists ordered by one (ADR-0035). */
  readonly choices?: PreviewChoices;
  /** Called with each write a form would have made (after the overlay changed). */
  readonly onWrite?: (write: PreviewWrite) => void;
  /** Called with each host action a form would have run (never run). */
  readonly onAction?: (action: PreviewAction) => void;
}

const key = (collection: string, id: string): string => `${collection}\n${id}`;
const pageKey = (request: PageRequest): string =>
  JSON.stringify([request.surface, request.slug, request.pageContext]);

function isRecord(value: unknown): value is PreviewRecord {
  return (
    isObject(value) &&
    typeof value['id'] === 'string' &&
    typeof value['version'] === 'number' &&
    isObject(value['body'])
  );
}

/** What the preview changed, on top of the live records; never sent anywhere. */
class Overlay {
  readonly #saved = new Map<string, PreviewRecord>();
  readonly #created = new Map<string, PreviewRecord[]>();
  /** Live records the preview has shown, so a form can save on top of them. */
  readonly #seen = new Map<string, PreviewRecord>();
  #count = 0;

  seen(collection: string, record: PreviewRecord): void {
    this.#seen.set(key(collection, record.id), record);
  }

  get(collection: string, id: string): PreviewRecord | undefined {
    return (
      this.#saved.get(key(collection, id)) ??
      this.#created.get(collection)?.find((record) => record.id === id)
    );
  }

  createdIn(collection: string): readonly PreviewRecord[] {
    return this.#created.get(collection) ?? [];
  }

  save(collection: string, id: string, values: JsonObject): PreviewRecord | undefined {
    const created = this.#created.get(collection);
    const index = created?.findIndex((record) => record.id === id) ?? -1;
    const previous = this.get(collection, id) ?? this.#seen.get(key(collection, id));
    if (!previous) return undefined;
    const next: PreviewRecord = {
      ...previous,
      version: previous.version + 1,
      updatedAt: new Date().toISOString(),
      updatedBy: PREVIEW_ACTOR,
      body: mergedBody(previous.body, values),
    };
    if (created && index >= 0) created[index] = next;
    else this.#saved.set(key(collection, id), next);
    return next;
  }

  create(collection: string, body: JsonObject): PreviewRecord {
    this.#count += 1;
    const now = new Date().toISOString();
    const record: PreviewRecord = {
      id: `preview-${this.#count}`,
      version: 1,
      createdAt: now,
      updatedAt: now,
      updatedBy: PREVIEW_ACTOR,
      body,
    };
    this.#created.set(collection, [...this.createdIn(collection), record]);
    return record;
  }
}

/**
 * The live panel with the overlay on top: a record the preview saved or created replaces the
 * live one, a list shows saved records as saved and created ones that match its filter at the
 * end; a summary's numbers stay as read. `null` when a record the page is about exists neither live nor in the overlay.
 */
function compose(
  live: ValidPanel,
  pageContext: JsonObject,
  overlay: Overlay,
  choices?: PreviewChoices,
): ValidPanel | null {
  const data: Record<string, JsonValue> = { ...live.data };
  const scope = { slot: pageContext };
  for (const [name, source] of Object.entries(live.tree.data)) {
    if (source === undefined) continue;
    if ('record' in source) {
      const { collection } = source.record;
      const id = resolveValue(source.record.id, scope);
      const current = live.data[name];
      if (isRecord(current)) overlay.seen(collection, current);
      const mine = typeof id === 'string' ? overlay.get(collection, id) : undefined;
      if (mine) data[name] = recordData(mine);
      else if (!isRecord(current)) return null;
    } else if ('query' in source) {
      // Aggregate numbers stay as read: the preview's own saves and creates do not change them.
      if (source.query.aggregate !== undefined) continue;
      const { collection } = source.query;
      const current = live.data[name];
      const items = isObject(current) && Array.isArray(current['items']) ? current['items'] : [];
      const limit = source.query.limit ?? 20;
      const where = resolveObject(source.query.where, scope);
      const shown: JsonObject[] = [];
      for (const item of items) {
        if (!isRecord(item)) continue;
        overlay.seen(collection, item);
        shown.push(recordData(overlay.get(collection, item.id) ?? item));
      }
      for (const record of overlay.createdIn(collection)) {
        const matches = Object.entries(where).every(
          ([field, value]) => record.body[field] === value,
        );
        if (matches) shown.push(recordData(record));
      }
      // The host ordered its records; records made in the preview join them in that order.
      const order = previewOrder(source.query, choices);
      data[name] = {
        items: ordered(shown, order).slice(0, limit),
        truncated: shown.length > limit || (isObject(current) && current['truncated'] === true),
      };
    }
  }
  const result = validatePanel({ ...live, data });
  return result.ok ? result.value : null;
}

/** A browser client for `EachformPage` over live reads and a write overlay (see the module). */
export function createLivePreviewPageClient(
  options: LivePreviewPageClientOptions,
): EachformBrowserClient {
  const overlay = new Overlay();
  // The last live answer per page and context: a form submit composes on top of it.
  const pages = new Map<string, ValidPanel>();

  return {
    fetchSlot() {
      return Promise.resolve({ panels: [] });
    },

    async fetchPage(request, fetchOptions = {}) {
      const live = await options.read(request, fetchOptions);
      if (live === null) return null;
      pages.set(pageKey(request), live);
      return compose(live, request.pageContext, overlay, options.choices);
    },

    submitPageForm(submission: PageFormSubmission) {
      const live = pages.get(pageKey(submission));
      const panel = live ? compose(live, submission.pageContext, overlay, options.choices) : null;
      if (!live || !panel) return Promise.resolve(rejected('Not part of this preview.'));
      if (submission.move !== undefined) {
        const moved = applyPreviewMove(
          panel,
          submission.formId,
          submission.move,
          submission.pageContext,
          overlay,
          options.onWrite,
        );
        if ('refused' in moved) return Promise.resolve(moved.refused);
        return Promise.resolve({
          kind: 'ok',
          panel: compose(live, submission.pageContext, overlay, options.choices),
          idempotencyKey: PREVIEW_IDEMPOTENCY_KEY,
          message: moved.moved,
        });
      }
      const refused = applyPreviewSubmit(
        panel,
        submission.formId,
        submission.pageContext,
        submission.values,
        overlay,
        { onWrite: options.onWrite, onAction: options.onAction },
      );
      if (refused) return Promise.resolve(refused);
      return Promise.resolve({
        kind: 'ok',
        panel: compose(live, submission.pageContext, overlay, options.choices),
        idempotencyKey: PREVIEW_IDEMPOTENCY_KEY,
        message: PREVIEW_SAVED,
      });
    },
  };
}

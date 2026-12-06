/**
 * Which sample record a previewed page is about. A page that shows one record (a job by
 * `jobId`, a feature record by `recordId`) renders only when its context names a record the
 * sample data has, so the preview picks one that exists and says which. Host samples often
 * have only a list resource (`jobs.list`) where a page reads one item (`jobs.get`): a missing
 * resource sample answers from a list sample of the same entity, the item whose id the input
 * names. Pure functions over the page tree and the fixtures; nothing here reads anything else.
 */

import type { JsonObject, JsonValue } from './json.ts';
import { collectionWords, isObject, resolveObject } from './preview-bind.ts';
import type { PreviewRecord } from './preview-bind.ts';

/** One sample record a page can be about. */
export interface PreviewContextOption {
  /** The context value that names it (a job id, a record id). */
  readonly id: string;
  /** How people name it: its title or name, else its id. */
  readonly label: string;
}

/** A page context key that names one record, and the sample records it may name. */
export interface PreviewContextChoice {
  /** The page context key, e.g. `jobId`. */
  readonly key: string;
  /** What the record is, in words: `job`, `checklist`. */
  readonly noun: string;
  readonly options: readonly PreviewContextOption[];
}

/** A JSON object among JSON values. */
const isJsonObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `jobs.get` -> `jobs`. */
const entityOf = (resource: string): string => resource.split('.')[0] ?? resource;

/** `jobs` -> `job`: the entity as one of it. */
function singular(entity: string): string {
  const words = collectionWords(entity);
  return words.length > 3 && words.endsWith('s') && !words.endsWith('ss')
    ? words.slice(0, -1)
    : words;
}

/** The context key a value binds to (`{ bind: 'slot.jobId' }` -> `jobId`), if it does. */
function contextKey(value: unknown): string | null {
  if (!isObject(value) || typeof value['bind'] !== 'string') return null;
  const [root, key, ...rest] = value['bind'].split('.');
  return root === 'slot' && key !== undefined && rest.length === 0 ? key : null;
}

function labelOf(item: JsonObject, fallback: string): string {
  for (const field of ['title', 'name', 'label', 'customerName']) {
    const value = item[field];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return fallback;
}

/** The items of every list sample of `entity` (`{ items: [...] }` under `<entity>.*`). */
function listItems(
  entity: string,
  resources: Readonly<Record<string, JsonValue>>,
): readonly { readonly id: string; readonly item: JsonObject }[] {
  const out: { id: string; item: JsonObject }[] = [];
  for (const [name, value] of Object.entries(resources)) {
    if (entityOf(name) !== entity || !isJsonObject(value)) continue;
    const items = value['items'];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const id = isJsonObject(item) ? item['id'] : undefined;
      if (isJsonObject(item) && typeof id === 'string') out.push({ id, item });
    }
  }
  return out;
}

/**
 * A resource's sample for `input`: its own sample, else the item of a list sample of the same
 * entity whose id is one of the input's values (`jobs.get {jobId}` from `jobs.list`), else `null`.
 */
export function previewResource(
  name: string,
  input: JsonObject,
  resources: Readonly<Record<string, JsonValue>>,
): JsonValue {
  const own = resources[name];
  if (own !== undefined) return own;
  const ids = new Set(Object.values(input).filter((value) => typeof value === 'string'));
  if (ids.size === 0) return null;
  return listItems(entityOf(name), resources).find(({ id }) => ids.has(id))?.item ?? null;
}

/** The page's data sources. */
function sourcesOf(tree: unknown): readonly Readonly<Record<string, unknown>>[] {
  const data = isObject(tree) ? tree['data'] : undefined;
  return isObject(data) ? Object.values(data).filter(isObject) : [];
}

/**
 * The context keys the page uses to name one record, with the sample records each may name:
 * a feature record by id (`record.id` bound to the context), or a host resource item whose input
 * is bound to the context and whose entity has a list sample. Each key once, first use first.
 */
export function previewContextChoices(
  page: { readonly tree: unknown },
  records: Readonly<Record<string, readonly PreviewRecord[]>>,
  resources: Readonly<Record<string, JsonValue>>,
): readonly PreviewContextChoice[] {
  const choices = new Map<string, PreviewContextChoice>();
  for (const source of sourcesOf(page.tree)) {
    const record = source['record'];
    if (isObject(record) && typeof record['collection'] === 'string') {
      const key = contextKey(record['id']);
      if (key === null || choices.has(key)) continue;
      const collection = record['collection'];
      choices.set(key, {
        key,
        noun: singular(collection),
        options: (records[collection] ?? []).map((item) => ({
          id: item.id,
          label: labelOf(item.body, item.id),
        })),
      });
      continue;
    }
    if (typeof source['resource'] !== 'string' || !isObject(source['input'])) continue;
    const entity = entityOf(source['resource']);
    for (const value of Object.values(source['input'])) {
      const key = contextKey(value);
      if (key === null || choices.has(key)) continue;
      const items = listItems(entity, resources);
      if (items.length === 0) continue;
      choices.set(key, {
        key,
        noun: singular(entity),
        options: items.map(({ id, item }) => ({ id, label: labelOf(item, id) })),
      });
    }
  }
  return [...choices.values()];
}

/**
 * The page context to preview with: `context`, with each record the page is about switched to
 * the first sample record when the one named is not in the sample data.
 */
export function previewContextFor(
  choices: readonly PreviewContextChoice[],
  context: JsonObject,
): JsonObject {
  const next: Record<string, JsonValue> = { ...context };
  for (const choice of choices) {
    const current = context[choice.key];
    const known = choice.options.some((option) => option.id === current);
    const first = choice.options[0];
    if (!known && first) next[choice.key] = first.id;
  }
  return next;
}

/** A resource source's input resolved against the page context. */
export function resourceInput(
  source: Readonly<Record<string, unknown>>,
  pageContext: JsonObject,
): JsonObject {
  return resolveObject(source['input'], { slot: pageContext });
}

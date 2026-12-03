/**
 * Additive-compatibility check between two versions of a collection's record schema.
 *
 * LOCAL DRAFT IMPLEMENTATION (phase2-shared-contracts.md §1: "Only new optional properties are
 * allowed. No removals, type changes or new required entries"). P2-P owns the canonical check;
 * when it lands, replace {@link checkAdditive} with it and keep the signature. Nothing else in
 * the storage layer depends on how the check works.
 *
 * This version is deliberately strict, so every record valid under the old schema stays valid
 * under the new one:
 *
 * - every keyword other than `properties` and the annotations (`title`, `description`,
 *   `$comment`, `examples`, `deprecated`) is unchanged, including `required`, `type`,
 *   `additionalProperties` and `$defs`;
 * - every old property is still there with exactly the same schema (nested changes, even
 *   additive ones, are rejected);
 * - new properties may be added, and none of them is required (follows from `required` being
 *   unchanged).
 */

import { canonicalize } from '@adaptive/protocol';

import { isJsonObject } from '../json-data.ts';
import type { JsonObject } from '../json-data.ts';

const ANNOTATIONS = new Set(['title', 'description', '$comment', 'examples', 'deprecated']);

/** `undefined` when `next` is an additive change of `previous`, else the first reason it is not. */
export function checkAdditive(previous: JsonObject, next: JsonObject): string | undefined {
  const keywords = new Set([...Object.keys(previous), ...Object.keys(next)]);
  for (const keyword of keywords) {
    if (keyword === 'properties' || ANNOTATIONS.has(keyword)) continue;
    if (!same(previous[keyword], next[keyword])) return `keyword ${keyword} changed`;
  }
  const before = isJsonObject(previous['properties']) ? previous['properties'] : {};
  const after = isJsonObject(next['properties']) ? next['properties'] : {};
  for (const [name, schema] of Object.entries(before)) {
    if (!Object.hasOwn(after, name)) return `property ${name} was removed`;
    if (!same(schema, after[name])) return `property ${name} changed`;
  }
  return undefined;
}

function same(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b;
  return canonicalize(a) === canonicalize(b);
}

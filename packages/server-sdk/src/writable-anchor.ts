/**
 * Writable anchors (ADR-0039): an access class may describe, as catalog metadata, which anchor
 * entities accept writes, e.g. jobs whose `status` is not `completed`. Plans use it to offer
 * create and edit links only where the host would accept the write. It never decides a write:
 * the class's `authorize` still runs for every create and update.
 */

import { EachformConfigError } from './errors.ts';
import type { RecordOperation } from './registry.ts';

/** Which anchor entities accept `create` and `update` (catalog metadata only). */
export interface WritableAnchorOptions {
  /** A top-level field of the anchor entity, as the resource that names it lists it. */
  readonly field: string;
  /** The values of `field` for which the host refuses writes (1 to 8). */
  readonly not: readonly string[];
  /** The rule in the host's words, e.g. "Nothing new can be added to a completed job." */
  readonly description: string;
}

const FIELD_NAME = /^[a-z][A-Za-z0-9]*$/;

/** Validates an access class's `writable` against its operations; `undefined` when absent. */
export function registerWritableAnchor(
  at: string,
  writable: WritableAnchorOptions | undefined,
  operations: ReadonlySet<RecordOperation>,
): WritableAnchorOptions | undefined {
  if (writable === undefined) return undefined;
  const value: unknown = writable;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new EachformConfigError(`${at}: writable must be { field, not, description }`);
  }
  for (const key of Object.keys(writable)) {
    if (!['field', 'not', 'description'].includes(key)) {
      throw new EachformConfigError(`${at}: writable has no option ${key}`);
    }
  }
  const field: unknown = writable.field;
  if (typeof field !== 'string' || !FIELD_NAME.test(field) || field.length > 64) {
    throw new EachformConfigError(`${at}: writable.field must be a field name (e.g. status)`);
  }
  const values: unknown = writable.not;
  if (
    !Array.isArray(values) ||
    values.length === 0 ||
    values.length > 8 ||
    !values.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 64) ||
    new Set(values).size !== values.length
  ) {
    throw new EachformConfigError(`${at}: writable.not must list 1 to 8 distinct values`);
  }
  const description: unknown = writable.description;
  if (typeof description !== 'string' || description.length === 0 || description.length > 500) {
    throw new EachformConfigError(`${at}: writable.description is required`);
  }
  if (!operations.has('create') && !operations.has('update')) {
    throw new EachformConfigError(
      `${at}: writable describes writes, but the class allows neither create nor update`,
    );
  }
  return { field, not: [...writable.not], description };
}

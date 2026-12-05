/**
 * Which storage changes a draft may make (ADR-0029), relative to the revision the tenant has
 * published. Records may already be saved under a published collection, and every revision in the
 * installation's history must stay able to read them (ADR-0020: the protocol's collection
 * compatibility check gates a revision becoming current). So, on a published collection:
 *
 * - fields are only added, and only as optional ones; a published field's schema (type, limits)
 *   and whether it is required never change, in either direction (`required_added`,
 *   `required_removed`, `property_changed`); published fields and collections are never removed;
 * - a published choice field may gain choices (ADR-0035: every saved value stays allowed), but
 *   a published choice is never removed or renamed (`property_changed`);
 * - indexes are only added, and only on fields added in this draft (`index_on_existing_field`).
 *
 * Everything new in the draft (a collection or a field the published revision does not have) may
 * change freely until it is published. A feature never published (`published: null`) has no
 * limits here.
 *
 * Each operation refuses a forbidden change up front with the messages below; `storageIssues`
 * is the backstop for any path (`replacePlan` included), using the protocol's own check with the
 * collection version bump simulated: raising `version` is the build's job, not the draft's.
 */

import { canonicalize, checkCollectionCompatibility } from '@eachform/protocol';
import type { FeaturePlan, IssueCode, PlanCollection } from '@eachform/protocol';

import { lowerCollection } from '../plan/lower.ts';
import { collectionOf, fieldSchemaOf } from './access.ts';
import { failure } from './failures.ts';
import type { OpFailure } from './failures.ts';

export function publishedCollection(
  published: FeaturePlan | null,
  name: string,
): PlanCollection | undefined {
  return published === null ? undefined : collectionOf(published, name);
}

/** The choices of a published string `enum` field, if `field` is one. */
export function publishedChoices(
  published: FeaturePlan | null,
  collection: string,
  field: string,
): readonly string[] | undefined {
  const definition = publishedCollection(published, collection);
  const schema = definition === undefined ? undefined : fieldSchemaOf(definition, field);
  return schema?.type === 'string' ? schema.enum : undefined;
}

/** Whether records saved under the published revision may hold `field` of `collection`. */
export function isPublishedField(
  published: FeaturePlan | null,
  collection: string,
  field: string,
): boolean {
  const definition = publishedCollection(published, collection);
  return definition !== undefined && fieldSchemaOf(definition, field) !== undefined;
}

/** A storage change the published revision forbids, as a failure (`at`: `<collection>[.<field>]`). */
export function storageRefusal(code: IssueCode, at: string): OpFailure {
  const [collection = '', field = ''] = at.split('.');
  const c = `\`${collection}\``;
  const f = `\`${field}\``;
  const forbidden = (message: string, alternative: string): OpFailure =>
    failure(`ops.storage.${code}`, message, alternative);
  switch (code) {
    case 'collection_removed':
      return forbidden(
        `collection ${c} is published: records may exist, so it cannot be removed`,
        `Keep ${c}; to hide it, remove the pages or views that show it.`,
      );
    case 'property_removed':
      return forbidden(
        `field ${f} of ${c} is published: records may hold it, so it cannot be removed`,
        `Keep ${f}; to hide it, leave it out of the views with setViewFields.`,
      );
    case 'property_changed':
      return forbidden(
        `field ${f} of ${c} is published: its type and limits cannot change, because records saved under it must stay valid`,
        `Keep ${f} as it is (choices may be added with addEnumValue); for another kind of value add a new optional field with addField.`,
      );

    case 'required_added':
      return forbidden(
        `field ${f} of ${c} cannot be required: ${c} is published and records saved before may not have it`,
        `Keep ${f} optional (required: false); a form can still ask for it.`,
      );
    case 'required_removed':
      return forbidden(
        `field ${f} of ${c} is published and required: an earlier revision rolled back to would refuse records saved without it`,
        `Keep ${f} required.`,
      );
    case 'index_removed':
      return forbidden(
        `${c} is published with an index on ${f}: the index must stay`,
        `Keep ${f} in the indexes of ${c}.`,
      );
    case 'index_on_existing_field':
      return forbidden(
        `records of ${c} saved before are not indexed by ${f}: a new index may only name a field added in this draft`,
        `Filter on a field added in this draft, or keep the indexes of ${c} as published.`,
      );
    case 'max_record_bytes_decreased':
      return forbidden(
        `maxRecordBytes of ${c} cannot go below the published value`,
        'Keep maxRecordBytes at least as large as published.',
      );
    case 'access_changed':
      return forbidden(
        `the access class and anchor of ${c} cannot change once published`,
        `Keep access and anchor of ${c} as published.`,
      );
    default:
      return forbidden(
        `this change to ${c} is not compatible with records saved under the published revision (${code})`,
        `Keep ${c} compatible: add optional fields and indexes on new fields only.`,
      );
  }
}

/** Removing a published choice: records may hold it (the protocol's `property_changed`). */
export function choiceRefusal(collection: string, field: string): OpFailure {
  return failure(
    'ops.storage.property_changed',
    `field \`${field}\` of \`${collection}\` is published: records may hold this choice, so it cannot be removed or renamed`,
    'Keep the choice; add new choices with addEnumValue, and change how a choice reads with the options of the fields showing it (setViewFields).',
  );
}

/** One storage issue: its protocol code and `<collection>[.<field>]`. */
export interface StorageIssue {
  readonly code: IssueCode;
  readonly at: string;
}

/** The lowered definition without its version, for "did it change at all". */
function shape(collection: PlanCollection): string {
  const { version: _version, ...rest } = lowerCollection(collection);
  return canonicalize(rest);
}

/**
 * Storage issues of `plan` against the published revision, as the protocol's check reports them
 * once the build raises the version of every changed collection.
 */
export function storageIssues(published: FeaturePlan | null, plan: FeaturePlan): StorageIssue[] {
  if (published === null) return [];
  const issues: StorageIssue[] = [];
  const names = Object.keys(published.collections ?? {}).toSorted();
  for (const name of names) {
    const before = collectionOf(published, name);
    if (before === undefined) continue;
    const after = collectionOf(plan, name);
    if (after === undefined) {
      issues.push({ code: 'collection_removed', at: name });
      continue;
    }
    if (shape(before) === shape(after)) continue;
    const previous = { ...lowerCollection(before), version: 1 };
    const next = { ...lowerCollection(after), version: 2 };
    issues.push(...checkCollectionCompatibility(name, previous, next));
  }
  return issues;
}

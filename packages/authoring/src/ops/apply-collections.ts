/**
 * Applying the feature and collection operations to a working copy of a normalized plan. Each
 * applier mutates `plan` in place and returns a failure instead when the operation cannot apply;
 * the batch then discards the copy. Schema and catalog rules are left to the checker, which runs
 * after the whole batch; the appliers refuse only what addressing and the published revision's
 * storage rules decide.
 */

import type { FeaturePlan, FieldSchema, PlanCollection } from '@eachform/protocol';

import {
  collectionOf,
  fieldSchemaOf,
  fieldViewsOver,
  pageOf,
  recordFieldOf,
  viewOf,
} from './access.ts';
import { choiceWords, choiceWordsFor } from './describe.ts';
import {
  choices,
  exists,
  failure,
  missing,
  missingCollection,
  missingField,
  missingPage,
  missingView,
} from './failures.ts';
import type { OpFailure } from './failures.ts';
import {
  choiceRefusal,
  isPublishedField,
  publishedChoices,
  publishedCollection,
  storageRefusal,
} from './storage-rules.ts';
import type {
  AddCollectionOp,
  AddEnumValueOp,
  AddFieldOp,
  RemoveCollectionOp,
  RemoveEnumValueOp,
  RemoveFieldOp,
  SetFeatureInfoOp,
  SetFieldLabelOp,
  SetFieldRequiredOp,
  SetIndexesOp,
  SetPermissionsOp,
  ViewField,
} from './types.ts';

/** What every applier knows besides the plan. */
export interface ApplyContext {
  readonly published: FeaturePlan | null;
}

type Result = OpFailure | undefined;

export function setFeatureInfo(plan: FeaturePlan, op: SetFeatureInfoOp): Result {
  if (op.description === undefined && op.version === undefined) {
    return failure(
      'ops.empty',
      'setFeatureInfo changes nothing',
      'Give `description` (or null to remove it), `version`, or both.',
    );
  }
  if (op.description === null) delete plan.feature.description;
  else if (op.description !== undefined) plan.feature.description = op.description;
  if (op.version !== undefined) plan.feature.version = op.version;
  return undefined;
}

export function setPermissions(plan: FeaturePlan, op: SetPermissionsOp): Result {
  plan.permissions = [...op.permissions];
  return undefined;
}

export function addCollection(plan: FeaturePlan, op: AddCollectionOp): Result {
  if (collectionOf(plan, op.collection) !== undefined) {
    return exists(
      'collection',
      `collection \`${op.collection}\` already exists`,
      'Choose another name, or change the existing collection with addField and setIndexes.',
    );
  }
  plan.collections ??= {};
  plan.collections[op.collection] = structuredClone(op.definition);
  return undefined;
}

export function removeCollection(
  plan: FeaturePlan,
  op: RemoveCollectionOp,
  context: ApplyContext,
): Result {
  if (collectionOf(plan, op.collection) === undefined)
    return missingCollection(plan, op.collection);
  if (publishedCollection(context.published, op.collection) !== undefined) {
    return storageRefusal('collection_removed', op.collection);
  }
  const collections = plan.collections ?? {};
  delete collections[op.collection];
  if (Object.keys(collections).length === 0) delete plan.collections;
  return undefined;
}

/** The collection and the field schema an operation addresses, or why not. */
function field(
  plan: FeaturePlan,
  collection: string,
  name: string,
): { collection: PlanCollection; schema: FieldSchema } | OpFailure {
  const definition = collectionOf(plan, collection);
  if (definition === undefined) return missingCollection(plan, collection);
  const schema = fieldSchemaOf(definition, name);
  if (schema === undefined) return missingField(plan, collection, name);
  return { collection: definition, schema };
}

const isFailure = (value: object): value is OpFailure => Object.hasOwn(value, 'code');

/**
 * Makes `name` required, keeping `required` in the record's property order where it already is
 * (inserted before the first required field that comes after it).
 */
function makeRequired(collection: PlanCollection, name: string): void {
  const record = collection.record;
  const required = record.required ?? [];
  if (required.includes(name)) return;
  const order = Object.keys(record.properties);
  const position = order.indexOf(name);
  const before = required.findIndex((other) => order.indexOf(other) > position);
  if (before === -1) required.push(name);
  else required.splice(before, 0, name);
  record.required = required;
}

function makeOptional(collection: PlanCollection, name: string): void {
  const record = collection.record;
  const required = (record.required ?? []).filter((other) => other !== name);
  if (required.length === 0) delete record.required;
  else record.required = required;
}

export function addField(plan: FeaturePlan, op: AddFieldOp, context: ApplyContext): Result {
  const collection = collectionOf(plan, op.collection);
  if (collection === undefined) return missingCollection(plan, op.collection);
  if (fieldSchemaOf(collection, op.field) !== undefined) {
    return exists(
      'field',
      `collection \`${op.collection}\` already has a field \`${op.field}\``,
      'Choose another field name, or change the existing field with setFieldLabel or setViewFields.',
    );
  }
  if (op.required === true && publishedCollection(context.published, op.collection)) {
    return storageRefusal('required_added', `${op.collection}.${op.field}`);
  }
  // A failure part-way leaves the working copy half-changed; the batch discards it.
  for (const ref of op.showIn ?? []) {
    const page = pageOf(plan, ref.page);
    if (page === undefined) return missingPage(plan, ref.page);
    const found = viewOf(page, ref.view);
    if (found === undefined) return missingView(ref.page, page, ref.view);
    const { view } = found;
    if (!('collection' in view) || view.collection !== op.collection) {
      return failure(
        'ops.view.other_collection',
        `view \`${ref.view}\` of page \`${ref.page}\` does not show collection \`${op.collection}\``,
        `In showIn, name only views over \`${op.collection}\`.`,
      );
    }
    if (view.kind === 'action' || view.kind === 'summary') {
      return failure(
        'ops.view.kind',
        view.kind === 'action'
          ? `view \`${ref.view}\` of page \`${ref.page}\` is an action form: it asks for action inputs, not record fields`
          : `view \`${ref.view}\` of page \`${ref.page}\` is a summary: it shows numbers, not record fields`,
        view.kind === 'action'
          ? 'Leave it out of showIn.'
          : 'Leave it out of showIn; add a tile with setSummaryTiles to show a number.',
      );
    }
    // A choice reads in words wherever it shows ("High", not `high`) until labelled otherwise.
    const options =
      op.schema.type === 'string' && op.schema.enum !== undefined
        ? { options: choiceWordsFor(op.schema.enum) }
        : {};
    if (view.kind === 'board') {
      // A card shows its title and at most four more values.
      view.fields.push({ label: op.label, value: { field: op.field }, ...options });
      continue;
    }
    const entry: ViewField =
      view.kind === 'list' || view.kind === 'detail'
        ? { label: op.label, value: { field: op.field }, ...options }
        : { field: op.field, label: op.label, ...options };
    view.fields.push(entry);
  }
  const properties = Object.entries(collection.record.properties);
  const position =
    op.before === undefined
      ? properties.length
      : properties.findIndex(([name]) => name === op.before);
  if (position === -1) return missingField(plan, op.collection, op.before ?? '');
  properties.splice(position, 0, [op.field, structuredClone(op.schema)]);
  collection.record.properties = Object.fromEntries(properties);
  if (op.required === true) makeRequired(collection, op.field);
  return undefined;
}

/** Removes every entry showing `field` from the views over `collection`. */
function removeFromViews(plan: FeaturePlan, collection: string, name: string): void {
  for (const { view } of fieldViewsOver(plan, collection)) {
    const fields: ViewField[] = view.fields;
    const kept = fields.filter((entry) => recordFieldOf(entry) !== name);
    if (kept.length !== fields.length) fields.splice(0, fields.length, ...kept);
  }
}

export function removeField(plan: FeaturePlan, op: RemoveFieldOp, context: ApplyContext): Result {
  const found = field(plan, op.collection, op.field);
  if (isFailure(found)) return found;
  if (isPublishedField(context.published, op.collection, op.field)) {
    return storageRefusal('property_removed', `${op.collection}.${op.field}`);
  }
  delete found.collection.record.properties[op.field];
  makeOptional(found.collection, op.field);
  removeFromViews(plan, op.collection, op.field);
  return undefined;
}

export function setFieldLabel(plan: FeaturePlan, op: SetFieldLabelOp): Result {
  const found = field(plan, op.collection, op.field);
  if (isFailure(found)) return found;
  const views = fieldViewsOver(plan, op.collection).filter(
    ({ pageId, viewId }) => op.in === undefined || (op.in.page === pageId && op.in.view === viewId),
  );
  let renamed = 0;
  for (const { view } of views) {
    for (const entry of view.fields) {
      if (recordFieldOf(entry) === op.field) {
        entry.label = op.label;
        renamed += 1;
      }
    }
  }
  if (renamed > 0) return undefined;
  if (op.in !== undefined) {
    const page = pageOf(plan, op.in.page);
    if (page === undefined) return missingPage(plan, op.in.page);
    if (viewOf(page, op.in.view) === undefined) return missingView(op.in.page, page, op.in.view);
    return failure(
      'ops.field.not_shown',
      `view \`${op.in.view}\` of page \`${op.in.page}\` does not show field \`${op.field}\``,
      'Add it to the view with setViewFields, or rename it where it is shown (leave out `in`).',
    );
  }
  return failure(
    'ops.field.not_shown',
    `field \`${op.field}\` of \`${op.collection}\` is not shown on any page, so it has no label to rename`,
    'Show it in a view with setViewFields, giving it the label there.',
  );
}

export function setFieldRequired(
  plan: FeaturePlan,
  op: SetFieldRequiredOp,
  context: ApplyContext,
): Result {
  const found = field(plan, op.collection, op.field);
  if (isFailure(found)) return found;
  const required = (found.collection.record.required ?? []).includes(op.field);
  if (required === op.required) return undefined;
  if (isPublishedField(context.published, op.collection, op.field)) {
    return storageRefusal(
      op.required ? 'required_added' : 'required_removed',
      `${op.collection}.${op.field}`,
    );
  }
  if (op.required) makeRequired(found.collection, op.field);
  else makeOptional(found.collection, op.field);
  return undefined;
}

/** The choices of a string `enum` field, or why it is not one. */
function choiceField(
  plan: FeaturePlan,
  collection: string,
  name: string,
): { values: string[] } | OpFailure {
  const found = field(plan, collection, name);
  if (isFailure(found)) return found;
  const { schema } = found;
  if (schema.type !== 'string' || schema.enum === undefined) {
    return failure(
      'ops.field.not_choice',
      `field \`${name}\` of \`${collection}\` is not a choice field (a string field with \`enum\`)`,
      'Add choices only to a string field with `enum`; for a new choice field use addField.',
    );
  }
  return { values: schema.enum };
}

/** Entries (form controls and shown values) of `field` that label its choices. */
function optionEntries(plan: FeaturePlan, collection: string, name: string) {
  return fieldViewsOver(plan, collection).flatMap(({ view }) =>
    (view.fields as readonly ViewField[]).filter(
      (entry) => recordFieldOf(entry) === name && 'options' in entry && entry.options !== undefined,
    ),
  );
}

/**
 * Adds a choice, also to a published field (ADR-0035): records saved under the published
 * revision hold one of its choices, all still allowed, so widening is additive.
 */
export function addEnumValue(plan: FeaturePlan, op: AddEnumValueOp): Result {
  const found = choiceField(plan, op.collection, op.field);
  if (isFailure(found)) return found;
  const { values } = found;
  if (values.includes(op.value)) {
    return exists(
      'choice',
      `field \`${op.field}\` already has the choice \`${op.value}\``,
      'Choose another value; to change how a choice reads, change the options of the fields showing it with setViewFields.',
    );
  }
  const position = op.before === undefined ? values.length : values.indexOf(op.before);
  if (position === -1) {
    return missing(
      'choice',
      `field \`${op.field}\` has no choice \`${op.before ?? ''}\` to insert before`,
      `Use before with one of ${choices(values)}, or leave it out to add the choice last.`,
    );
  }
  values.splice(position, 0, op.value);
  // Where the other choices read as labels, the new one does too: as given, or in words.
  for (const entry of optionEntries(plan, op.collection, op.field)) {
    if ('options' in entry && entry.options) {
      entry.options[op.value] = op.label ?? choiceWords(op.value);
    }
  }
  return undefined;
}

export function removeEnumValue(
  plan: FeaturePlan,
  op: RemoveEnumValueOp,
  context: ApplyContext,
): Result {
  const found = choiceField(plan, op.collection, op.field);
  if (isFailure(found)) return found;
  const { values } = found;
  if (!values.includes(op.value)) {
    return missing(
      'choice',
      `field \`${op.field}\` has no choice \`${op.value}\``,
      `Remove one of ${choices(values)}.`,
    );
  }
  if (publishedChoices(context.published, op.collection, op.field)?.includes(op.value) === true) {
    // Records may hold a published choice: removing it would make them invalid.
    return choiceRefusal(op.collection, op.field);
  }
  if (values.length === 1) {
    return failure(
      'ops.field.last_choice',
      `\`${op.value}\` is the only choice of field \`${op.field}\``,
      'A choice field keeps at least one choice; remove the field with removeField instead.',
    );
  }
  values.splice(values.indexOf(op.value), 1);
  for (const entry of optionEntries(plan, op.collection, op.field)) {
    if ('options' in entry && entry.options) delete entry.options[op.value];
  }
  return undefined;
}

export function setIndexes(plan: FeaturePlan, op: SetIndexesOp, context: ApplyContext): Result {
  const collection = collectionOf(plan, op.collection);
  if (collection === undefined) return missingCollection(plan, op.collection);
  const published = publishedCollection(context.published, op.collection);
  if (published !== undefined) {
    const dropped = published.indexes.find((name) => !op.indexes.includes(name));
    if (dropped !== undefined)
      return storageRefusal('index_removed', `${op.collection}.${dropped}`);
    const existing = op.indexes.find(
      (name) =>
        !published.indexes.includes(name) &&
        isPublishedField(context.published, op.collection, name),
    );
    if (existing !== undefined) {
      return storageRefusal('index_on_existing_field', `${op.collection}.${existing}`);
    }
  }
  collection.indexes = [...op.indexes];
  return undefined;
}

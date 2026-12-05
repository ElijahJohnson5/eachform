/**
 * Product-language names for plan elements, for changelog lines and rebase conflicts: what a
 * tenant administrator sees in Studio's stream and History. Never IDs or enum codes: a field is
 * its label in the views (or its name in words), a choice is its option label, a page is its
 * title, a role is its name in words.
 */

import type { FeaturePlan, FieldSchema, PlanBinding, PlanStep, PlanView } from '@eachform/protocol';

import {
  collectionOf,
  fieldSchemaOf,
  isCollectionView,
  pageOf,
  recordFieldOf,
  viewOf,
  viewsOver,
} from './access.ts';

export const quote = (text: string): string => `“${text}”`;

/** An identifier in words: `needs_attention` → `Needs attention`, `jobs.addInternalNote` → `Add internal note`. */
export function words(id: string): string {
  const last = id.split('.').at(-1) ?? id;
  const spaced = last
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replaceAll(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
  return spaced.length === 0 ? id : `${spaced[0]?.toUpperCase() ?? ''}${spaced.slice(1)}`;
}

/** `A`, `A and B`, `A, B and C`. */
export function list(items: readonly string[], conjunction = 'and'): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} ${conjunction} ${items.at(-1) ?? ''}`;
}

/** A collection's name: its record title, or its name in words. */
export function collectionName(plan: FeaturePlan, name: string): string {
  return collectionOf(plan, name)?.record.title ?? words(name);
}

/** How a field reads: its first label in the plan's views, its title, or its name in words. */
export function fieldLabel(plan: FeaturePlan, collection: string, field: string): string {
  for (const { view } of viewsOver(plan, collection)) {
    for (const entry of view.fields) if (recordFieldOf(entry) === field) return entry.label;
  }
  const definition = collectionOf(plan, collection);
  const schema = definition === undefined ? undefined : fieldSchemaOf(definition, field);
  return schema?.title ?? words(field);
}

/**
 * How a new choice reads when nobody said (ADR-0035): a value in lower case in words with a
 * capital (`high` → "High", `in_progress` → "In progress"); any other value as it was written.
 */
export function choiceWords(value: string): string {
  if (value !== value.toLowerCase()) return value;
  const spaced = value.replaceAll(/[_-]+/g, ' ').trim();
  if (spaced === '') return value;
  return `${spaced.charAt(0).toUpperCase()}${spaced.slice(1)}`;
}

/** Labels for each of `values` as they read when nobody said ({@link choiceWords}). */
export function choiceWordsFor(values: readonly string[]): Record<string, string> {
  return Object.fromEntries(values.map((value) => [value, choiceWords(value)]));
}

/** A choice's option label in a form or a list, if any entry of the field gives one. */
function labelledChoice(
  plan: FeaturePlan,
  collection: string,
  field: string,
  value: string,
): string | undefined {
  for (const { view } of viewsOver(plan, collection)) {
    for (const entry of view.fields) {
      if (recordFieldOf(entry) !== field || !('options' in entry) || !entry.options) continue;
      const label = Object.hasOwn(entry.options, value) ? entry.options[value] : undefined;
      if (label !== undefined) return label;
    }
  }
  return undefined;
}

/** How a choice reads: its option label in a form or a list, or the value in words. */
export function choiceLabel(
  plan: FeaturePlan,
  collection: string,
  field: string,
  value: string,
): string {
  return labelledChoice(plan, collection, field, value) ?? words(value);
}

/** Options for a new entry of a choice field: each value's label elsewhere, or in words. */
export function choiceOptions(
  plan: FeaturePlan,
  collection: string,
  field: string,
  values: readonly string[],
): Record<string, string> {
  return Object.fromEntries(
    values.map((value) => [
      value,
      labelledChoice(plan, collection, field, value) ?? choiceWords(value),
    ]),
  );
}

/** The kind of value a field holds, in words. */
export function typeWords(schema: FieldSchema): string {
  switch (schema.type) {
    case 'string':
      switch (schema.kind) {
        case 'date':
          return 'date';
        case 'dateTime':
          return 'date and time';
        case 'longText':
          return 'long text';
        case 'reference':
          // What it names: "person" for the host's users, else the entity in words ("job").
          return schema.entity === 'user' ? 'person' : words(schema.entity ?? '').toLowerCase();
        default:
          return schema.enum === undefined ? 'text' : 'choice';
      }
    case 'integer':
      return schema.kind === 'money' ? `amount in ${schema.currency ?? ''}` : 'whole number';
    case 'number':
      return 'number';
    case 'boolean':
      return 'yes/no';
    case 'array':
      return 'list';
    default:
      return 'group of values';
  }
}

/** The order of a list sorted by a field of `schema`, in words: "earliest first", "A to Z". */
export function sortWords(schema: FieldSchema | undefined, descending: boolean): string {
  const [up, down] = ((): [string, string] => {
    if (schema?.type === 'string' && (schema.kind === 'date' || schema.kind === 'dateTime')) {
      return ['earliest first', 'latest first'];
    }
    if (schema?.type === 'string' && schema.enum !== undefined) {
      return ['in the order of its choices', 'in reverse order of its choices'];
    }
    if (schema?.type === 'integer' || schema?.type === 'number') {
      return ['lowest first', 'highest first'];
    }
    if (schema?.type === 'boolean') return ['no first', 'yes first'];
    return ['A to Z', 'Z to A'];
  })();
  return descending ? down : up;
}

export function pageName(plan: FeaturePlan, pageId: string): string {
  return pageOf(plan, pageId)?.title ?? words(pageId);
}

/** Where a view is, for "… on X": the view's title, else its page's title. */
export function placeName(plan: FeaturePlan, pageId: string, viewId: string): string {
  const page = pageOf(plan, pageId);
  if (page === undefined) return words(pageId);
  const view = viewOf(page, viewId)?.view;
  return (
    view?.title ??
    (view && isCollectionView(view) && view.kind === 'action' ? view.submitLabel : undefined) ??
    page.title
  );
}

/** A view as a noun: `the section “High severity”`, `a list of Issues`, `a form to add Equipment`. */
export function viewNoun(plan: FeaturePlan, view: PlanView): string {
  if (view.title !== undefined) return `the section ${quote(view.title)}`;
  if (view.kind === 'summary') return `a summary of ${collectionName(plan, view.collection)}`;
  if (view.kind === 'board') return `a board of ${collectionName(plan, view.collection)}`;
  if (!isCollectionView(view)) return view.kind === 'list' ? 'a list' : 'a details section';
  const records = collectionName(plan, view.collection);
  switch (view.kind) {
    case 'list':
      return `a list of ${records}`;
    case 'detail':
      return `the details of ${records}`;
    case 'edit':
      return `a form to edit ${records}`;
    case 'create':
      return `a form to add ${records}`;
    default:
      return view.submitLabel === undefined
        ? `an action on ${records}`
        : `the action ${quote(view.submitLabel)}`;
  }
}

/** Roles in words: `Supervisor and Admin`. */
export function roleWords(roles: readonly string[]): string {
  return list(roles.map(words));
}

/** An action's name in words (`jobs.addInternalNote` → `Add internal note`). */
export function actionName(action: string): string {
  return words(action);
}

/** A step as a noun: `the step “Add internal note”`, `the change of Status`. */
export function stepNoun(plan: FeaturePlan, collection: string, step: PlanStep): string {
  if ('action' in step) return `the step ${quote(actionName(step.action))}`;
  return `the change of ${fieldLabel(plan, collection, step.transition.field)}`;
}

/** A filter or binding value in words. */
export function bindingWords(
  plan: FeaturePlan,
  collection: string,
  field: string,
  binding: PlanBinding,
): string {
  if (binding.context !== undefined) {
    const noun = words(binding.context.replace(/Id$/, '')).toLowerCase();
    return `the current ${noun}`;
  }
  if (binding.record !== undefined) return 'this record';
  if (binding.field !== undefined) return `its ${fieldLabel(plan, collection, binding.field)}`;
  const value = binding.const;
  if (typeof value === 'string') return quote(choiceLabel(plan, collection, field, value));
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  return value === null || value === undefined ? 'empty' : String(value);
}

/** A permission in words: the contract's description, or the name in words. */
export function permissionWords(contract: unknown, name: string): string {
  const permissions =
    typeof contract === 'object' && contract !== null
      ? Reflect.get(contract, 'permissions')
      : undefined;
  const entry =
    typeof permissions === 'object' && permissions !== null && Object.hasOwn(permissions, name)
      ? Reflect.get(permissions, name)
      : undefined;
  const description =
    typeof entry === 'object' && entry !== null ? Reflect.get(entry, 'description') : undefined;
  return quote(typeof description === 'string' ? description : words(name));
}

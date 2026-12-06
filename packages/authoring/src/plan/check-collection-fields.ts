/**
 * The plan checker's fields of list, detail, edit and create views over the plan's collections
 * (ADR-0016): displayed values in lists and details, form controls in edits and creates, a
 * create's fixed values (`set`) and the required fields it must ask for or fix, then the view's
 * links. Action views have their own fields (`action-view.ts`).
 */

import type { CollectionView, PlanBinding, PlanCollection } from '@eachform/protocol';

import { bindingKind, isComputedValue } from './binding.ts';
import { checkViewExpressions } from './check-expressions.ts';
import { checkReferenceField } from './check-kinds.ts';
import { checkLinks } from './check-links.ts';
import type { CheckContext, PageScope, ValueTypes } from './check-support.ts';
import { SCALARS, list, pointerSegment } from './check-support.ts';
import { controlFor } from './controls.ts';
import type { JsonType } from './schema-types.ts';
import {
  describeField,
  literalProblem,
  literalType,
  propertyNames,
  schemaAt,
  typesOf,
} from './schema-types.ts';

/** One view over one of the plan's collections, as the collection view checks share it. */
export interface CollectionViewScope {
  readonly ctx: CheckContext;
  readonly view: CollectionView;
  /** JSON Pointer of the view. */
  readonly vat: string;
  readonly page: PageScope;
  readonly collection: PlanCollection;
  /** A route-context binding of the page: the field's schema, reported when it does not exist. */
  readonly contextField: (path: string, at: string) => unknown;
}

/** Fields: displayed values (list, detail) or form controls (edit, create); `set`; links. */
export function checkCollectionFields(scope: CollectionViewScope): void {
  const { ctx, view, vat, page } = scope;
  const { report } = ctx;
  const record = scope.collection.record;
  const anchorField = scope.collection.anchor.field;
  const editing = view.kind === 'edit' || view.kind === 'create';
  const edited = new Set<string>();
  const displayed = (binding: PlanBinding, at: string): ValueTypes =>
    checkCollectionDisplayed(scope, binding, at);
  for (const [index, field] of view.fields.entries()) {
    const at = `${vat}/fields/${index}`;
    const isEdit = Object.hasOwn(field, 'field');
    // A form shows computed values (ADR-0037) among its controls, but no other values.
    const computed = 'value' in field && isComputedValue(field.value);
    if ('input' in field || (isEdit !== editing && !(editing && computed))) {
      report(
        'plan.field.kind',
        at,
        editing
          ? `a ${view.kind} view takes form fields ({ "field", "label" }), not displayed values`
          : `a ${view.kind} view shows values ({ "label", "value" }), not form fields`,
        editing
          ? 'Write { "field": "<record field>", "label": "…" }.'
          : 'Write { "label": "…", "value": { "field": "<record field>" } }, or use an edit view.',
      );
      continue;
    }
    if ('input' in field) continue;
    if (!('field' in field)) {
      if (isComputedValue(field.value)) {
        if (field.options !== undefined) checkOptions(scope, field.options, undefined, '', at);
        continue;
      }
      displayed(field.value, `${at}/value`);
      const shown = bindingKind(field.value);
      if (shown.kind === 'field') checkReferenceField(scope, shown.path, `${at}/value`);
      if (field.options !== undefined) {
        const property = shown.kind === 'field' ? record.properties[shown.path] : undefined;
        checkOptions(scope, field.options, property, shown.kind === 'field' ? shown.path : '', at);
      }
      continue;
    }
    const property = record.properties[field.field];
    if (property === undefined) {
      report(
        'plan.field.unknown',
        `${at}/field`,
        `collection \`${view.collection}\` has no field \`${field.field}\``,
        `Edit one of its fields: ${list(
          Object.keys(record.properties)
            .filter((name) => name !== anchorField)
            .toSorted(),
        )}.`,
      );
      continue;
    }
    if (edited.has(field.field)) {
      report(
        'plan.field.duplicate',
        `${at}/field`,
        `field \`${field.field}\` already has a control in this form`,
        'Give each record field at most one control per form.',
      );
      continue;
    }
    edited.add(field.field);
    checkReferenceField(scope, field.field, `${at}/field`);
    const control = controlFor(property);
    const editable = Object.keys(record.properties)
      .filter((name) => name !== anchorField && !('problem' in controlFor(record.properties[name])))
      .toSorted();
    if (field.field === anchorField) {
      report(
        'plan.field.not_editable',
        `${at}/field`,
        `\`${field.field}\` is the collection's anchor: it comes from the authorized route context and never changes`,
        `Remove it; edit one of: ${list(editable)}.`,
      );
    } else if ('problem' in control) {
      report(
        'plan.field.not_editable',
        `${at}/field`,
        `field \`${field.field}\` cannot be edited in a view: ${control.problem}`,
        `Edit fields of the supported types (${list(page.storage?.fieldTypes ?? ['string', 'enum', 'integer', 'number', 'boolean'])}): ${list(editable)}.`,
      );
    } else if (field.options !== undefined) {
      checkOptions(scope, field.options, property, field.field, at);
    }
  }
  if (view.kind === 'create') checkCreateSet(scope, edited);
  checkViewExpressions(scope);
  checkLinks(ctx, view.links, vat, (binding, at) => displayed(binding, at));
}

/**
 * `options` of a form control or a shown value: labels for values of `field`, a record field
 * that is an enum (a shown value's field is `''` when it binds no record field).
 */
function checkOptions(
  scope: CollectionViewScope,
  options: Readonly<Record<string, string | undefined>>,
  property: PlanCollection['record']['properties'][string] | undefined,
  field: string,
  at: string,
): void {
  const found = property === undefined ? undefined : controlFor(property);
  const control = found === undefined || 'problem' in found ? undefined : found;
  const values = control?.kind === 'select' ? control.values : [];
  const unknown = Object.keys(options).filter((value) => !values.includes(value));
  if (control?.kind === 'select' && unknown.length === 0) return;
  scope.ctx.report(
    'plan.field.options',
    `${at}/options`,
    control?.kind === 'select'
      ? `options label values field \`${field}\` does not have: ${list(unknown)}`
      : field === ''
        ? 'only a record field that is an enum has options to label'
        : `field \`${field}\` is not an enum, so it has no options to label`,
    control?.kind === 'select'
      ? `Label only its enum values: ${list([...values])}.`
      : 'Remove options.',
  );
}

/** A displayed value of a collection view: a literal, the route context or a scalar record field. */
function checkCollectionDisplayed(
  scope: CollectionViewScope,
  binding: PlanBinding,
  at: string,
): ValueTypes {
  const { view } = scope;
  const { report } = scope.ctx;
  const record = scope.collection.record;
  const bound = bindingKind(binding);
  if (bound.kind === 'const') return literalType(bound.value);
  if (bound.kind === 'record') {
    if (view.kind === 'create') {
      report(
        'plan.view.members',
        at,
        'a create view shows no record, so it has no record fields',
        'Bind a route context field or a literal.',
      );
      return undefined;
    }
    return new Set<JsonType>(['string']);
  }
  if (bound.kind === 'context') {
    const field = scope.contextField(bound.path, at);
    return field ? typesOf(field, scope.page.contextSchema) : undefined;
  }
  if (view.kind === 'create') {
    report(
      'plan.view.members',
      `${at}/field`,
      'a create view shows no record, so it has no record fields',
      'Bind a route context field or a literal.',
    );
    return undefined;
  }
  const target = schemaAt(record, bound.path, record);
  if (!target) {
    report(
      'plan.field.unknown',
      `${at}/field`,
      `collection \`${view.collection}\` has no field \`${bound.path}\``,
      `Show one of its fields: ${list(propertyNames(record))}, or a record field ({ "record": "id" }).`,
    );
    return undefined;
  }
  const types = typesOf(target, record);
  if (types && ![...types].some((type) => SCALARS.has(type))) {
    report(
      'plan.binding.type_mismatch',
      at,
      `\`${bound.path}\` is ${[...types].join(' or ')}, which displays as nothing`,
      'Show a string, number or boolean field inside it instead.',
    );
  }
  return types;
}

/**
 * A create's fixed values (`set`): record fields the form does not ask for, each a literal the
 * field's schema takes. They count toward the required fields.
 */
function checkCreateSet(scope: CollectionViewScope, edited: ReadonlySet<string>): void {
  const { view, vat } = scope;
  const { report } = scope.ctx;
  const record = scope.collection.record;
  const anchorField = scope.collection.anchor.field;
  const fixed = new Set<string>();
  const settable = Object.keys(record.properties)
    .filter((name) => name !== anchorField && !edited.has(name))
    .toSorted();
  for (const [field, constant] of Object.entries(view.set ?? {})) {
    if (constant === undefined) continue;
    const at = `${vat}/set/${pointerSegment(field)}`;
    const property = record.properties[field];
    if (property === undefined) {
      report(
        'plan.set.unknown_field',
        at,
        `collection \`${view.collection}\` has no field \`${field}\``,
        `Fix one of its fields the form does not ask for: ${list(settable)}.`,
      );
      continue;
    }
    fixed.add(field);
    if (field === anchorField) {
      report(
        'plan.set.anchor',
        at,
        `\`${field}\` is the collection's anchor: it comes from the authorized route context, never from a fixed value`,
        'Remove it from set; `anchor` binds it to the route context.',
      );
    } else if (edited.has(field)) {
      report(
        'plan.set.form_field',
        at,
        `field \`${field}\` is also a form field: a value is either asked for or fixed, not both`,
        `Remove \`${field}\` from set, or remove its form field.`,
      );
    } else {
      const problem = literalProblem(constant.const, property);
      if (problem !== undefined) {
        report(
          'plan.set.value',
          `${at}/const`,
          `\`${field}\` cannot be fixed to ${JSON.stringify(constant.const)}: ${problem}`,
          `Fix \`${field}\` to ${describeField(property)}, or ask for it with a form field.`,
        );
      }
    }
  }
  const missing = (record.required ?? []).filter(
    (name) => name !== anchorField && !edited.has(name) && !fixed.has(name),
  );
  if (missing.length > 0) {
    report(
      'plan.create.missing_required',
      `${vat}/fields`,
      `a new record needs ${list(missing)}, which the form neither asks for nor fixes`,
      `Add a field for each of ${list(missing)}, or fix its value with set ({ "<field>": { "const": … } }); the anchor comes from the route context.`,
    );
  }
}

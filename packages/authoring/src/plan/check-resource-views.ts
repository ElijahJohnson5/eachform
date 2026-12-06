/**
 * The plan checker's views over host resources (ADR-0015, slice 3): the resource is authorable
 * and read by the page's surface, its inputs are bound to literals or the route context with
 * fitting types, a list shows the elements of an output array, and displayed values are scalar
 * output fields, route-context fields or literals.
 */

import type { PlanBinding, ResourceView } from '@eachform/protocol';

import { bindingKind, isComputedValue } from './binding.ts';
import { checkResourceExpressions } from './check-expressions.ts';
import { checkLinks } from './check-links.ts';
import type { Capability, CheckContext, PageScope, Report, ValueTypes } from './check-support.ts';
import { SCALARS, checkLiteral, list, pointerSegment } from './check-support.ts';
import {
  fits,
  isRequired,
  itemsOf,
  literalType,
  propertyNames,
  requiredNames,
  schemaAt,
  typesOf,
} from './schema-types.ts';

/** A resource view (slice 3), at `vat`, plus its links. */
export function checkResourceView(
  ctx: CheckContext,
  view: ResourceView,
  vat: string,
  page: PageScope,
  surface: Capability | undefined,
): void {
  const { report, capability, schemaOf } = ctx;
  const { contextSchema, contextFields } = page;
  const source = view.source;
  const resourceId = `resource:${source.resource}`;
  const resource = capability(resourceId);
  const surfaceReads = (surface?.relationships ?? [])
    .filter((r) => r.type === 'reads' && r.target !== undefined)
    .map((r) => (r.target ?? '').replace(/^resource:/, ''));
  if (!resource?.authorable) {
    const readable = surfaceReads.filter((name) => capability(`resource:${name}`)?.authorable);
    report(
      'plan.capability.unavailable',
      `${vat}/source/resource`,
      resource
        ? `resource \`${source.resource}\` is not authorable${ctx.reasonFor(resourceId)}`
        : `resource \`${source.resource}\` is not in the catalog`,
      `Read one of the resources this surface offers: ${list(readable)}.`,
    );
  } else {
    for (const permission of resource.permissions) {
      ctx.need(permission, `${vat}/source/resource`);
    }
    if (surface && !surfaceReads.includes(source.resource)) {
      report(
        'plan.capability.not_on_surface',
        `${vat}/source/resource`,
        `page surface \`${page.surface}\` does not offer resource \`${source.resource}\``,
        `Read one of the resources this surface offers: ${list(surfaceReads)}.`,
      );
    }
  }
  const inputSchema = schemaOf(resource, 'input');
  const outputSchema = schemaOf(resource, 'output');

  // Input bindings: literals or route context, type-checked against the input schema.
  const inputFields = propertyNames(inputSchema);
  for (const [field, binding] of Object.entries(source.input)) {
    if (binding === undefined) continue;
    const bindingAt = `${vat}/source/input/${pointerSegment(field)}`;
    const target = schemaAt(inputSchema, field);
    if (!target) {
      if (resource) {
        report(
          'plan.binding.unknown_field',
          bindingAt,
          `resource \`${source.resource}\` has no input field \`${field}\``,
          `Bind one of its input fields: ${list(inputFields)}.`,
        );
      }
      continue;
    }
    const bound = bindingKind(binding);
    if (bound.kind === 'field' || bound.kind === 'record') {
      report(
        'plan.binding.direction',
        bindingAt,
        'a resource input cannot be bound to resource output or a record',
        'Bind the input to a literal ({ "const": … }) or a route context field ({ "context": … }).',
      );
      continue;
    }
    if (bound.kind === 'const') {
      checkLiteral(bound.value, target, inputSchema, bindingAt, `input \`${field}\``, report);
      continue;
    }
    page.usesContext = true;
    if (contextSchema === undefined) continue;
    const contextField = schemaAt(contextSchema, bound.path);
    if (!contextField) {
      report(
        'plan.context.unsupported',
        `${bindingAt}/context`,
        `page surface \`${page.surface}\` has no route context field \`${bound.path}\``,
        `Use one of its context fields: ${list(contextFields)}, or a literal.`,
      );
      continue;
    }
    if (!fits(typesOf(contextField, contextSchema), typesOf(target, inputSchema))) {
      report(
        'plan.binding.type_mismatch',
        bindingAt,
        `context field \`${bound.path}\` does not have the type input \`${field}\` needs`,
        'Bind a context field of the input’s type, or a literal.',
      );
    } else if (isRequired(inputSchema, field) && !isRequired(contextSchema, bound.path)) {
      report(
        'plan.binding.optional_context',
        bindingAt,
        `context field \`${bound.path}\` is optional, but input \`${field}\` is required: the page is not found without it`,
        'Open the page only with this context (no navigation entry), or bind a literal.',
        'warning',
      );
    }
  }
  if (resource) {
    for (const field of requiredNames(inputSchema)) {
      if (!Object.hasOwn(source.input, field)) {
        report(
          'plan.binding.missing_required',
          `${vat}/source/input`,
          `resource \`${source.resource}\` needs input \`${field}\``,
          `Bind \`${field}\` to a literal or a route context field.`,
        );
      }
    }
  }

  // Displayed values: output fields (of the list element for lists), context or literals.
  let valueSchema: unknown = outputSchema;
  const valueRoot: unknown = outputSchema;
  if (view.kind === 'list') {
    if (view.items === undefined) {
      report(
        'plan.view.items',
        vat,
        'a list view needs `items`: the output field holding the array',
        `Set items to an array field of the output: ${list(propertyNames(outputSchema))}.`,
      );
      valueSchema = undefined;
    } else if (resource) {
      const array = schemaAt(outputSchema, view.items);
      const element = array ? itemsOf(array, outputSchema) : undefined;
      if (!array) {
        report(
          'plan.binding.unknown_field',
          `${vat}/items`,
          `resource \`${source.resource}\` output has no field \`${view.items}\``,
          `Use an array field of the output: ${list(propertyNames(outputSchema))}.`,
        );
      } else if (!element) {
        report(
          'plan.binding.type_mismatch',
          `${vat}/items`,
          `output field \`${view.items}\` is not an array`,
          'Use a list view over an array field, or a detail view.',
        );
      }
      valueSchema = element;
    }
  } else if (view.items !== undefined) {
    report(
      'plan.view.items',
      `${vat}/items`,
      'a detail view shows one value; `items` is for list views',
      'Remove items, or use kind "list".',
    );
  }
  const scope: DisplayScope = {
    resource: resource ? source.resource : undefined,
    valueSchema,
    valueRoot,
    contextSchema,
    contextFields,
    surface: page.surface,
    report,
  };
  checkResourceExpressions(ctx, view.fields, vat);
  for (const [index, displayed] of view.fields.entries()) {
    if (isComputedValue(displayed.value)) continue;
    checkDisplayed(displayed.value, `${vat}/fields/${index}/value`, scope);
    if (displayed.options !== undefined) {
      report(
        'plan.field.options',
        `${vat}/fields/${index}/options`,
        'only a record field that is an enum has options to label',
        'Remove options.',
      );
    }
  }
  checkLinks(ctx, view.links, vat, (binding, at) => checkDisplayed(binding, at, scope));
}

interface DisplayScope {
  readonly resource: string | undefined;
  readonly valueSchema: unknown;
  readonly valueRoot: unknown;
  readonly contextSchema: unknown;
  readonly contextFields: readonly string[];
  readonly surface: string;
  readonly report: Report;
}

/** A displayed value: an output field, a context field or a literal, and scalar. */
function checkDisplayed(binding: PlanBinding, at: string, scope: DisplayScope): ValueTypes {
  const { report } = scope;
  const bound = bindingKind(binding);
  if (bound.kind === 'const') return literalType(bound.value);
  if (bound.kind === 'record') {
    report(
      'plan.view.members',
      at,
      'record system fields exist only in views over the plan’s collections',
      'Bind a field of the resource output ({ "field": … }), a route context field or a literal.',
    );
    return undefined;
  }
  const fromContext = bound.kind === 'context';
  const path = bound.path;
  const schema = fromContext ? scope.contextSchema : scope.valueSchema;
  const root = fromContext ? scope.contextSchema : scope.valueRoot;
  if (!fromContext && scope.resource === undefined) return undefined;
  if (schema === undefined) return undefined;
  const target = schemaAt(schema, path, root);
  if (!target) {
    if (fromContext) {
      report(
        'plan.context.unsupported',
        `${at}/context`,
        `page surface \`${scope.surface}\` has no route context field \`${path}\``,
        `Use one of its context fields: ${list(scope.contextFields)}.`,
      );
    } else {
      report(
        'plan.binding.unknown_field',
        `${at}/field`,
        `resource \`${scope.resource}\` output has no field \`${path}\` here`,
        `Show one of: ${list(propertyNames(schema, root))}.`,
      );
    }
    return undefined;
  }
  const types = typesOf(target, root);
  if (types && ![...types].some((type) => SCALARS.has(type))) {
    report(
      'plan.binding.type_mismatch',
      at,
      `\`${path}\` is ${[...types].join(' or ')}, which displays as nothing`,
      'Show a string, number or boolean field inside it instead.',
    );
  }
  return types;
}

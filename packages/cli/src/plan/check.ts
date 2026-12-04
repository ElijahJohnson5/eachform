/**
 * The FeaturePlanV1 checker (ADR-0015): validates a `feature-plan` against a Capability Catalog
 * and the contract it was exported from, and explains every problem with a stable code, a JSON
 * Pointer into the plan and a supported alternative.
 *
 * The plan is trusted compiler input, not a trust grant: whatever passes here is lowered into an
 * ordinary feature bundle (`lower.ts`) that the runtime verifies like any other, and installs
 * still need host grants. The checker never branches on feature names: it reads only the
 * catalog's capabilities, schemas and relationships.
 *
 * Codes (`severity` `error` unless noted):
 *
 * - `plan.schema`: not a schema-valid `feature-plan`
 * - `plan.pin.stale_catalog`, `plan.pin.stale_contract`: the plan pins another catalog or
 *   contract than the one given; `plan.pin.catalog_contract_mismatch`: the catalog was exported
 *   from another contract
 * - `plan.capability.unavailable`: the surface or resource is not in the catalog or not
 *   authorable; `plan.capability.not_on_surface`: the surface does not read that resource
 * - `plan.context.unsupported`: the route context has no such field
 * - `plan.binding.unknown_field`, `plan.binding.type_mismatch`, `plan.binding.direction` (an
 *   input bound to resource output), `plan.binding.missing_required`,
 *   `plan.binding.optional_context` (warning: the page is not found without it)
 * - `plan.permission.missing` (a used capability needs a permission the plan does not request),
 *   `plan.permission.unknown` (not in the contract), `plan.permission.unused` (warning)
 * - `plan.navigation.unsupported` (no authorable navigation for the surface),
 *   `plan.navigation.requires_context` (an entry would open a page that needs route context)
 * - `plan.page.slug_conflict`, `plan.view.items` (a list without `items`, or a detail with them)
 */

import { ProtocolError, digestJson, validateValue } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan, PlanBinding } from '@eachform/protocol';

import { bindingKind } from './binding.ts';
import {
  allowedValues,
  fits,
  isRequired,
  itemsOf,
  literalType,
  propertyNames,
  requiredNames,
  schemaAt,
  typesOf,
} from './schema-types.ts';

/** One problem found in a plan. */
export interface PlanDiagnostic {
  /** Stable code, e.g. `plan.capability.unavailable`. */
  readonly code: string;
  readonly severity: 'error' | 'warning';
  /** JSON Pointer into the plan (`''` for the whole plan). */
  readonly pointer: string;
  readonly message: string;
  /** A supported alternative: what to write instead. */
  readonly alternative: string;
}

/** Result of {@link checkPlan}. */
export interface PlanCheck {
  /** No `error` diagnostics. */
  readonly ok: boolean;
  readonly diagnostics: readonly PlanDiagnostic[];
  /** The schema-valid plan (absent with `plan.schema`). */
  readonly plan?: FeaturePlan;
  readonly catalogDigest: string;
  readonly contractDigest: string;
}

/** What {@link checkPlan} checks a plan against. */
export interface PlanInputs {
  readonly plan: unknown;
  readonly catalog: unknown;
  readonly contract: unknown;
}

type Capability = NonNullable<CapabilityCatalog['capabilities'][string]>;

const list = (names: readonly string[]): string =>
  names.length === 0 ? '(none)' : names.map((name) => `\`${name}\``).join(', ');

/** Escapes one JSON Pointer segment. */
export function pointerSegment(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

/** The plan, or why it is not a valid `feature-plan` document. */
function validPlan(value: unknown): FeaturePlan | ProtocolError {
  try {
    validateValue('feature-plan', value);
    return value;
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error;
    return error;
  }
}

/**
 * Checks `plan` against `catalog` and `contract`. Pure and deterministic: the same inputs give
 * the same diagnostics in the same order.
 *
 * @throws {ProtocolError} when the catalog or contract is not a valid protocol document
 */
export function checkPlan(inputs: PlanInputs): PlanCheck {
  // Input errors, not plan problems: these throw.
  const { catalog, contract } = inputs;
  validateValue('capability-catalog', catalog);
  validateValue('contract-bundle', contract);
  const catalogDigest = digestJson(catalog);
  const contractDigest = digestJson(contract);
  const diagnostics: PlanDiagnostic[] = [];
  const report = (
    code: string,
    pointer: string,
    message: string,
    alternative: string,
    severity: PlanDiagnostic['severity'] = 'error',
  ): void => {
    diagnostics.push({ code, severity, pointer, message, alternative });
  };
  const done = (plan?: FeaturePlan): PlanCheck => ({
    ok: diagnostics.every((d) => d.severity !== 'error'),
    diagnostics,
    ...(plan ? { plan } : {}),
    catalogDigest,
    contractDigest,
  });

  if (catalog.contract !== contractDigest) {
    report(
      'plan.pin.catalog_contract_mismatch',
      '',
      `the catalog was exported from contract ${catalog.contract}, not the given ${contractDigest}`,
      'Export the contract and the catalog together from the same host build, then check again.',
    );
  }

  const plan = validPlan(inputs.plan);
  if (plan instanceof ProtocolError) {
    const error = plan;
    const pointer = /^(\/[^:\s]*)/.exec(error.message)?.[1] ?? '';
    report(
      'plan.schema',
      pointer,
      `not a valid feature plan (${error.stage}): ${error.message}`,
      'Follow protocol/schemas/feature-plan.schema.json: planVersion 1, feature, pins, permissions and pages with one list or detail view each.',
    );
    return done();
  }

  if (plan.pins.catalog !== catalogDigest) {
    report(
      'plan.pin.stale_catalog',
      '/pins/catalog',
      `the plan was written against catalog ${plan.pins.catalog}; the current catalog is ${catalogDigest}`,
      `Review the plan against the current catalog, then set pins.catalog to ${catalogDigest}.`,
    );
  }
  if (plan.pins.contract !== contractDigest) {
    report(
      'plan.pin.stale_contract',
      '/pins/contract',
      `the plan was written against contract ${plan.pins.contract}; the current contract is ${contractDigest}`,
      `Review the plan against the current contract, then set pins.contract to ${contractDigest}.`,
    );
  }

  const capability = (id: string): Capability | undefined => catalog.capabilities[id];
  const authorable = (kind: string): string[] =>
    Object.values(catalog.capabilities)
      .filter((c): c is Capability => c !== undefined && c.kind === kind && c.authorable)
      .map((c) => c.name)
      .toSorted();
  const reasonFor = (id: string): string => {
    const why = catalog.diagnostics.find((d) => d.capability === id && d.severity === 'warning');
    return why ? `: ${why.message}` : ' (the host has not offered it to feature authoring)';
  };
  const schemaOf = (c: Capability | undefined, role: 'context' | 'input' | 'output'): unknown => {
    const key = c?.schemas[role];
    return key === undefined ? undefined : catalog.schemas[key];
  };

  // Each permission a used capability needs, with where it is first needed.
  const needed = new Map<string, string>();
  const need = (permission: string, pointer: string): void => {
    if (!needed.has(permission)) needed.set(permission, pointer);
  };
  const slugs = new Map<string, string>();
  for (const [pageId, page] of Object.entries(plan.pages)) {
    if (page === undefined) continue;
    const at = `/pages/${pointerSegment(pageId)}`;
    const previous = slugs.get(page.slug);
    if (previous !== undefined) {
      report(
        'plan.page.slug_conflict',
        `${at}/slug`,
        `slug \`${page.slug}\` is already used by page \`${previous}\``,
        'Give every page its own slug.',
      );
    }
    slugs.set(page.slug, pageId);

    // The surface.
    const surfaceId = `pageSurface:${page.surface}`;
    const surface = capability(surfaceId);
    if (!surface?.authorable) {
      report(
        'plan.capability.unavailable',
        `${at}/surface`,
        surface
          ? `page surface \`${page.surface}\` is not authorable${reasonFor(surfaceId)}`
          : `page surface \`${page.surface}\` is not in the catalog`,
        `Use an authorable page surface: ${list(authorable('pageSurface'))}.`,
      );
    } else {
      for (const permission of surface.permissions) need(permission, `${at}/surface`);
    }
    // An unusable surface is reported once, not again for every context binding.
    const contextSchema = surface?.authorable ? schemaOf(surface, 'context') : undefined;
    const contextFields = propertyNames(contextSchema);

    // Navigation.
    if (page.navigation) {
      const navigation = capability(`navigation:${page.surface}`);
      if (!navigation?.authorable) {
        report(
          'plan.navigation.unsupported',
          `${at}/navigation`,
          `page surface \`${page.surface}\` has no authorable navigation placement`,
          'Remove navigation and link to the page from an existing place, or use a surface with navigation.',
        );
      }
    }

    // The source.
    const view = page.view;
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
        `${at}/view/source/resource`,
        resource
          ? `resource \`${source.resource}\` is not authorable${reasonFor(resourceId)}`
          : `resource \`${source.resource}\` is not in the catalog`,
        `Read one of the resources this surface offers: ${list(readable)}.`,
      );
    } else {
      for (const permission of resource.permissions) {
        need(permission, `${at}/view/source/resource`);
      }
      if (surface && !surfaceReads.includes(source.resource)) {
        report(
          'plan.capability.not_on_surface',
          `${at}/view/source/resource`,
          `page surface \`${page.surface}\` does not offer resource \`${source.resource}\``,
          `Read one of the resources this surface offers: ${list(surfaceReads)}.`,
        );
      }
    }
    const inputSchema = schemaOf(resource, 'input');
    const outputSchema = schemaOf(resource, 'output');

    // Input bindings: literals or route context, type-checked against the input schema.
    let usesContext = false;
    const inputFields = propertyNames(inputSchema);
    for (const [field, binding] of Object.entries(source.input)) {
      if (binding === undefined) continue;
      const bindingAt = `${at}/view/source/input/${pointerSegment(field)}`;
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
      if (bound.kind === 'field') {
        report(
          'plan.binding.direction',
          bindingAt,
          'a resource input cannot be bound to resource output',
          'Bind the input to a literal ({ "const": … }) or a route context field ({ "context": … }).',
        );
        continue;
      }
      if (bound.kind === 'const') {
        checkLiteral(bound.value, target, inputSchema, bindingAt, `input \`${field}\``, report);
        continue;
      }
      usesContext = true;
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
            `${at}/view/source/input`,
            `resource \`${source.resource}\` needs input \`${field}\``,
            `Bind \`${field}\` to a literal or a route context field.`,
          );
        }
      }
    }
    if (page.navigation && usesContext) {
      report(
        'plan.navigation.requires_context',
        `${at}/navigation`,
        'a navigation entry opens the page without route context, but its source reads the context',
        'Remove navigation from this page, or bind its inputs to literals.',
      );
    }

    // Displayed values: output fields (of the list element for lists), context or literals.
    let valueSchema: unknown = outputSchema;
    let valueRoot: unknown = outputSchema;
    if (view.kind === 'list') {
      if (view.items === undefined) {
        report(
          'plan.view.items',
          `${at}/view`,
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
            `${at}/view/items`,
            `resource \`${source.resource}\` output has no field \`${view.items}\``,
            `Use an array field of the output: ${list(propertyNames(outputSchema))}.`,
          );
        } else if (!element) {
          report(
            'plan.binding.type_mismatch',
            `${at}/view/items`,
            `output field \`${view.items}\` is not an array`,
            'Use a list view over an array field, or a detail view.',
          );
        }
        valueSchema = element;
      }
    } else if (view.items !== undefined) {
      report(
        'plan.view.items',
        `${at}/view/items`,
        'a detail view shows one value; `items` is for list views',
        'Remove items, or use kind "list".',
      );
    }
    for (const [index, displayed] of view.fields.entries()) {
      const fieldAt = `${at}/view/fields/${index}/value`;
      checkDisplayed(displayed.value, fieldAt, {
        resource: resource ? source.resource : undefined,
        valueSchema,
        valueRoot,
        contextSchema,
        contextFields,
        surface: page.surface,
        report,
      });
    }
  }

  // Permissions: requested exactly as needed, all declared by the contract.
  const requested = new Set(plan.permissions);
  for (const [index, permission] of plan.permissions.entries()) {
    if (!Object.hasOwn(contract.permissions, permission)) {
      report(
        'plan.permission.unknown',
        `/permissions/${index}`,
        `permission \`${permission}\` is not declared by the contract`,
        `Request only contract permissions: ${list(Object.keys(contract.permissions).toSorted())}.`,
      );
    } else if (!needed.has(permission)) {
      report(
        'plan.permission.unused',
        `/permissions/${index}`,
        `permission \`${permission}\` is requested but nothing in the plan needs it`,
        'Remove it: a feature requests only what it uses.',
        'warning',
      );
    }
  }
  for (const [permission, usedAt] of [...needed].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    if (!requested.has(permission)) {
      report(
        'plan.permission.missing',
        usedAt,
        `this capability needs permission \`${permission}\`, which the plan does not request`,
        `Add "${permission}" to permissions (an installer then decides whether to grant it).`,
      );
    }
  }
  return done(plan);
}

type Report = (
  code: string,
  pointer: string,
  message: string,
  alternative: string,
  severity?: PlanDiagnostic['severity'],
) => void;

/** A literal against the schema it is bound into. */
function checkLiteral(
  value: unknown,
  target: unknown,
  root: unknown,
  at: string,
  what: string,
  report: Report,
): void {
  const types = typesOf(target, root);
  if (!fits(literalType(value), types)) {
    report(
      'plan.binding.type_mismatch',
      at,
      `${what} takes ${[...(types ?? [])].join(' or ')}, not ${[...literalType(value)].join('')}`,
      `Bind a ${[...(types ?? [])].join(' or ')} literal.`,
    );
    return;
  }
  const allowed = allowedValues(target, root);
  if (allowed && !allowed.some((candidate) => candidate === value)) {
    report(
      'plan.binding.type_mismatch',
      at,
      `${what} is not one of its allowed values`,
      `Use one of: ${allowed.map((v) => JSON.stringify(v)).join(', ')}.`,
    );
  }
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

const SCALARS: ReadonlySet<string> = new Set(['string', 'number', 'integer', 'boolean', 'null']);

/** A displayed value: an output field, a context field or a literal, and scalar. */
function checkDisplayed(binding: PlanBinding, at: string, scope: DisplayScope): void {
  const { report } = scope;
  const bound = bindingKind(binding);
  if (bound.kind === 'const') return;
  const fromContext = bound.kind === 'context';
  const path = bound.path;
  const schema = fromContext ? scope.contextSchema : scope.valueSchema;
  const root = fromContext ? scope.contextSchema : scope.valueRoot;
  if (!fromContext && scope.resource === undefined) return;
  if (schema === undefined) return;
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
    return;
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
}

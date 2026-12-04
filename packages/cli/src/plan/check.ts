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
 * - `plan.schema`: not a schema-valid `feature-plan`; one diagnostic per distinct schema problem,
 *   at the offending value (an unknown member: the member itself), naming the member for missing
 *   and unknown ones, and explaining a failed `oneOf`/`anyOf` by its most relevant alternative
 *   (`explainSchema`)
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
 *
 * Collections and collection views (catalog version 2, ADR-0016):
 *
 * - `plan.collection.unknown` (a view names a collection the plan does not declare),
 *   `plan.collection.foreign` (`<feature>/<collection>`: another feature's collection),
 *   `plan.collection.schema` (not a valid `feature-storage` collection: subset or semantic
 *   violation), `plan.collection.unused` (warning)
 * - `plan.access.unavailable` (no storage in the catalog, or the access class is not offered on
 *   the page's surface), `plan.access.operation` (the view needs an operation the class does not
 *   allow: list → `list`, detail → `read`, edit → `read` + `update`, create → `create`)
 * - `plan.anchor.field` (not a required top-level string field), `plan.anchor.unknown_entity`
 *   (no capability names the entity), `plan.anchor.mismatch` (the class anchors another entity),
 *   `plan.anchor.not_on_surface` (a create's anchor, or an anchored list's value, is not the
 *   route-context field the class names its entity with)
 * - `plan.field.unknown` (not a field of the record schema), `plan.field.not_editable` (array,
 *   object, `const`, numeric enum or the anchor), `plan.field.kind` (displayed values in an edit
 *   or create view, or form fields in a list or detail view), `plan.field.duplicate`,
 *   `plan.field.options` (labels for values the enum does not have)
 * - `plan.query.not_indexed` (a list filters on a field without an index)
 * - `plan.view.record_context` (detail and edit read the record id from the surface's record
 *   context), `plan.view.members` (a member or binding the view kind does not take),
 *   `plan.view.id` (a view in `views` without an id, or a repeated one), `plan.view.forms` (more
 *   forms than a page holds), `plan.create.missing_required` (a create form neither asks for nor
 *   fixes one of the record's required fields besides the anchor)
 * - A create view's fixed values (`set`): `plan.set.unknown_field` (not a field of the record
 *   schema), `plan.set.anchor` (the anchor), `plan.set.form_field` (also a form field),
 *   `plan.set.value` (the literal is not a value of the field: type, `const`, `enum`, lengths,
 *   bounds); a `set` on another view kind is `plan.view.members`
 * - `plan.link.unknown_page` (no such page in the plan), `plan.link.context` (not a route-context
 *   field of the target page's surface)
 */

import { ProtocolError, digestJson, explainSchema, validateValue } from '@eachform/protocol';
import type {
  AccessClass,
  CapabilityCatalog,
  CollectionView,
  FeaturePlan,
  PlanBinding,
  PlanCollection,
  PlanLink,
  ResourceView,
  SchemaProblem,
  StorageSupport,
  SurfaceStorage,
} from '@eachform/protocol';

import { checkActionView } from './action-view.ts';
import {
  bindingKind,
  isCollectionView,
  isResourceView,
  pageViews,
  viewOperations,
} from './binding.ts';
import { controlFor } from './controls.ts';
import { lowerCollection } from './lower.ts';
import type { JsonType } from './schema-types.ts';
import {
  allowedValues,
  describeField,
  fits,
  isRequired,
  itemsOf,
  literalProblem,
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
    const problems = plan.stage === 'schema' ? explainSchema('feature-plan', inputs.plan) : [];
    for (const problem of problems) {
      report('plan.schema', problem.pointer, problem.message, schemaAlternative(problem));
    }
    if (problems.length === 0) {
      report(
        'plan.schema',
        '',
        `not a valid feature plan (${plan.stage}): ${plan.message}`,
        SCHEMA_HINT,
      );
    }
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

  // The plan's own collections (ADR-0016), before the pages that use them.
  const storage = catalog.catalogVersion === 2 ? catalog.storage : undefined;
  const collections = plan.collections ?? {};
  const collectionNames = Object.keys(collections).toSorted();
  const usedCollections = new Set<string>();
  const entities = catalogEntities(catalog);
  const classesNamed = (name: string): { surface: string; access: AccessClass }[] =>
    Object.entries(storage?.surfaces ?? {}).flatMap(([surface, support]) => {
      const access = support?.accessClasses[name];
      return access ? [{ surface, access }] : [];
    });
  const allClasses = [
    ...new Set(
      Object.values(storage?.surfaces ?? {}).flatMap((support) =>
        Object.keys(support?.accessClasses ?? {}),
      ),
    ),
  ].toSorted();
  for (const name of collectionNames) {
    const collection = collections[name];
    if (collection === undefined) continue;
    const at = `/collections/${pointerSegment(name)}`;
    const problem = storageProblem(name, collection);
    if (problem !== undefined) {
      report(
        'plan.collection.schema',
        at,
        `collection \`${name}\` is not a valid feature-storage collection: ${problem}`,
        'Use the record schema subset of protocol/schemas/feature-storage.schema.json: a closed object of string, number, integer, boolean, array and object fields (no pattern or format), indexes on top-level string, integer or boolean fields, and every required name declared.',
      );
    }
    const anchor = collection.record.properties[collection.anchor.field];
    const required = collection.record.required ?? [];
    if (anchor?.type !== 'string' || !required.includes(collection.anchor.field)) {
      const candidates = Object.entries(collection.record.properties)
        .filter(([field, schema]) => schema?.type === 'string' && required.includes(field))
        .map(([field]) => field);
      report(
        'plan.anchor.field',
        `${at}/anchor/field`,
        `anchor field \`${collection.anchor.field}\` is not a required top-level string field of the record`,
        `Anchor on a required string field (${list(candidates)}), or add one that holds the ${collection.anchor.entity} id.`,
      );
    }
    if (!entities.has(collection.anchor.entity)) {
      report(
        'plan.anchor.unknown_entity',
        `${at}/anchor/entity`,
        `no capability in the catalog names a \`${collection.anchor.entity}\` entity`,
        `Anchor records to an entity the catalog names: ${list([...entities].toSorted())}.`,
      );
    }
    if (storage === undefined) {
      report(
        'plan.access.unavailable',
        `${at}/access`,
        `access class \`${collection.access}\` cannot be checked: the catalog (version ${catalog.catalogVersion}) describes no storage`,
        'Export a version 2 catalog (with `storage`) from a host that registers access classes on a page surface, then check again.',
      );
      continue;
    }
    const offered = classesNamed(collection.access);
    if (offered.length === 0) {
      report(
        'plan.access.unavailable',
        `${at}/access`,
        `no page surface offers access class \`${collection.access}\``,
        `Use an access class the host offers: ${list(allClasses)}.`,
      );
    } else if (entities.has(collection.anchor.entity)) {
      const other = offered.find(({ access }) => access.anchor.entity !== collection.anchor.entity);
      if (other) {
        report(
          'plan.anchor.mismatch',
          `${at}/anchor/entity`,
          `access class \`${collection.access}\` anchors records to \`${other.access.anchor.entity}\`, not \`${collection.anchor.entity}\``,
          `Anchor the collection to \`${other.access.anchor.entity}\`, or use an access class anchored to \`${collection.anchor.entity}\`.`,
        );
      }
    }
  }

  /** Links of a view: the target page exists, and its context names fields of its surface. */
  const checkLinks = (
    links: readonly PlanLink[] | undefined,
    vat: string,
    checkValue: (binding: PlanBinding, at: string) => ReadonlySet<JsonType> | undefined,
  ): void => {
    for (const [index, link] of (links ?? []).entries()) {
      const at = `${vat}/links/${index}`;
      const target = plan.pages[link.page];
      if (target === undefined) {
        report(
          'plan.link.unknown_page',
          `${at}/page`,
          `the plan has no page \`${link.page}\``,
          `Link to one of the plan's pages: ${list(Object.keys(plan.pages).toSorted())}.`,
        );
        continue;
      }
      const targetSurface = capability(`pageSurface:${target.surface}`);
      const targetContext = targetSurface?.authorable
        ? schemaOf(targetSurface, 'context')
        : undefined;
      for (const [name, binding] of Object.entries(link.context ?? {})) {
        if (binding === undefined) continue;
        const bindingAt = `${at}/context/${pointerSegment(name)}`;
        const field = schemaAt(targetContext, name);
        if (targetContext !== undefined && !field) {
          report(
            'plan.link.context',
            bindingAt,
            `page \`${link.page}\` (surface \`${target.surface}\`) has no route context field \`${name}\``,
            `Pass one of its context fields: ${list(propertyNames(targetContext))}.`,
          );
          continue;
        }
        const bound = bindingKind(binding);
        if (bound.kind === 'const') {
          if (field)
            checkLiteral(
              bound.value,
              field,
              targetContext,
              bindingAt,
              `context \`${name}\``,
              report,
            );
          continue;
        }
        const types = checkValue(binding, bindingAt);
        if (field && types && !fits(types, typesOf(field, targetContext))) {
          report(
            'plan.binding.type_mismatch',
            bindingAt,
            `the bound value does not have the type context \`${name}\` of page \`${link.page}\` needs`,
            'Bind a value of the context field’s type, or a literal.',
          );
        }
      }
    }
  };

  /** A resource view (slice 3), at `vat`, plus its links. */
  const checkResourceView = (
    view: ResourceView,
    vat: string,
    page: PageScope,
    surface: Capability | undefined,
  ): void => {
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
          ? `resource \`${source.resource}\` is not authorable${reasonFor(resourceId)}`
          : `resource \`${source.resource}\` is not in the catalog`,
        `Read one of the resources this surface offers: ${list(readable)}.`,
      );
    } else {
      for (const permission of resource.permissions) {
        need(permission, `${vat}/source/resource`);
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
    for (const [index, displayed] of view.fields.entries()) {
      checkDisplayed(displayed.value, `${vat}/fields/${index}/value`, scope);
    }
    checkLinks(view.links, vat, (binding, at) => checkDisplayed(binding, at, scope));
  };

  /** A view over one of the plan's collections (ADR-0016). */
  const checkCollectionView = (view: CollectionView, vat: string, page: PageScope): void => {
    const { contextSchema, contextFields } = page;
    const declared = collectionNames;
    if (view.collection.includes('/')) {
      report(
        'plan.collection.foreign',
        `${vat}/collection`,
        `\`${view.collection}\` names another feature's collection; a plan may only use its own collections`,
        `Use one of this plan's collections (${list(declared)}), or declare the data this feature needs under collections. Feature-to-feature record access is not supported.`,
      );
      return;
    }
    const collection = collections[view.collection];
    if (collection === undefined) {
      report(
        'plan.collection.unknown',
        `${vat}/collection`,
        `the plan declares no collection \`${view.collection}\` (a plan may only use its own collections)`,
        declared.length > 0
          ? `Use one of this plan's collections: ${list(declared)}, or declare it under collections.`
          : `Declare \`${view.collection}\` under collections, with its record schema, indexes, access class and anchor.`,
      );
      return;
    }
    usedCollections.add(view.collection);
    const record = collection.record;
    const anchorField = collection.anchor.field;

    // The access class on this page's surface, and the operations the view needs.
    const access = page.support?.accessClasses[collection.access];
    if (page.storage !== undefined && page.surfaceAuthorable && access === undefined) {
      report(
        'plan.access.unavailable',
        `${vat}/collection`,
        `page surface \`${page.surface}\` does not offer access class \`${collection.access}\``,
        `Place the page on a surface that offers \`${collection.access}\`, or use one of this surface's classes: ${list(Object.keys(page.support?.accessClasses ?? {}).toSorted())}.`,
      );
    }
    if (access) {
      const missing = viewOperations(view.kind).filter((op) => !access.operations.includes(op));
      if (missing.length > 0) {
        const kinds = (['list', 'detail', 'edit', 'create'] as const).filter((kind) =>
          viewOperations(kind).every((op) => access.operations.includes(op)),
        );
        report(
          'plan.access.operation',
          `${vat}/kind`,
          `a ${view.kind} view needs ${missing.map((op) => `\`${op}\``).join(' and ')}, which access class \`${collection.access}\` does not allow on \`${page.surface}\``,
          `Use a view kind the class allows (${list(kinds)}); it allows ${list([...access.operations])}.`,
        );
      }
    }

    // Members by kind.
    const allowed: Readonly<Record<CollectionView['kind'], readonly string[]>> = {
      list: ['where', 'limit', 'links'],
      detail: ['record', 'links'],
      edit: ['record', 'links', 'submitLabel'],
      create: ['anchor', 'set', 'links', 'submitLabel'],
      action: ['record', 'submitLabel', 'steps'],
    };
    for (const member of [
      'where',
      'limit',
      'record',
      'anchor',
      'set',
      'links',
      'submitLabel',
      'steps',
    ] as const) {
      if (view[member] !== undefined && !allowed[view.kind].includes(member)) {
        report(
          'plan.view.members',
          `${vat}/${member}`,
          `a ${view.kind} view has no \`${member}\``,
          `Remove it; a ${view.kind} view takes ${list([...allowed[view.kind], 'fields', 'title', 'id'])}.`,
        );
      }
    }

    /** A route-context binding of this page: the field exists; returns its schema. */
    const contextField = (path: string, at: string): unknown => {
      page.usesContext = true;
      if (contextSchema === undefined) return undefined;
      const field = schemaAt(contextSchema, path);
      if (!field) {
        report(
          'plan.context.unsupported',
          `${at}/context`,
          `page surface \`${page.surface}\` has no route context field \`${path}\``,
          `Use one of its context fields: ${list(contextFields)}.`,
        );
      }
      return field;
    };

    // The record a detail or edit view shows: by id from the surface's record context.
    if (view.kind === 'detail' || view.kind === 'edit' || view.kind === 'action') {
      const recordContext = page.support?.recordContext;
      const alternative =
        recordContext === undefined
          ? `Page surface \`${page.surface}\` passes no record id; show records in a list view instead.`
          : `Bind record to { "context": "${recordContext}" }.`;
      if (view.record === undefined) {
        report(
          'plan.view.record_context',
          vat,
          `a ${view.kind} view needs \`record\`: the route context field holding the record id`,
          alternative,
        );
      } else {
        const bound = bindingKind(view.record);
        if (bound.kind !== 'context' || bound.path !== recordContext) {
          report(
            'plan.view.record_context',
            `${vat}/record`,
            `the record id must come from the surface's record context${recordContext === undefined ? ', which this surface does not have' : ` \`${recordContext}\``}`,
            alternative,
          );
        } else {
          contextField(bound.path, `${vat}/record`);
        }
      }
    }

    // A list's query: equality on indexed fields from literals or the route context.
    if (view.kind === 'list') {
      for (const [field, binding] of Object.entries(view.where ?? {})) {
        if (binding === undefined) continue;
        const at = `${vat}/where/${pointerSegment(field)}`;
        const property = record.properties[field];
        if (property === undefined) {
          report(
            'plan.field.unknown',
            at,
            `collection \`${view.collection}\` has no field \`${field}\``,
            `Filter on one of its indexed fields: ${list(collection.indexes)}.`,
          );
          continue;
        }
        if (!collection.indexes.includes(field)) {
          report(
            'plan.query.not_indexed',
            at,
            `field \`${field}\` of collection \`${view.collection}\` is not indexed; lists filter by equality on indexes only`,
            `Filter on an indexed field (${list(collection.indexes)}), or add \`${field}\` to the collection's indexes.`,
          );
        }
        const bound = bindingKind(binding);
        if (bound.kind === 'const') {
          checkLiteral(bound.value, property, property, at, `field \`${field}\``, report);
        } else if (bound.kind === 'context') {
          const source = contextField(bound.path, at);
          if (source && !fits(typesOf(source, contextSchema), typesOf(property, property))) {
            report(
              'plan.binding.type_mismatch',
              at,
              `context field \`${bound.path}\` does not have the type field \`${field}\` needs`,
              'Bind a context field of the field’s type, or a literal.',
            );
          }
          if (
            field === anchorField &&
            access?.anchor.context !== undefined &&
            bound.path !== access.anchor.context
          ) {
            report(
              'plan.anchor.not_on_surface',
              at,
              `the anchor \`${anchorField}\` must come from route context field \`${access.anchor.context}\`, which names the ${access.anchor.entity}`,
              `Bind it to { "context": "${access.anchor.context}" }.`,
            );
          }
        } else {
          report(
            'plan.binding.direction',
            at,
            'a query value cannot be bound to a record or resource output',
            'Bind it to a literal ({ "const": … }) or a route context field ({ "context": … }).',
          );
        }
      }
    }

    // A create's anchor: from the route context field naming the class's anchor entity.
    if (view.kind === 'create') {
      const anchorContext = access?.anchor.context;
      const alternative =
        anchorContext === undefined
          ? `Page surface \`${page.surface}\` names no ${collection.anchor.entity} in its route context; create records on a surface whose access class names its anchor.`
          : `Bind anchor to { "context": "${anchorContext}" }.`;
      if (view.anchor === undefined) {
        report(
          'plan.anchor.not_on_surface',
          vat,
          `a create view needs \`anchor\`: the route context field naming the record's ${collection.anchor.entity}`,
          alternative,
        );
      } else {
        const bound = bindingKind(view.anchor);
        if (bound.kind !== 'context' || (access !== undefined && bound.path !== anchorContext)) {
          report(
            'plan.anchor.not_on_surface',
            `${vat}/anchor`,
            `the anchor must come from the route context field that names the ${collection.anchor.entity}${anchorContext === undefined ? '' : ` (\`${anchorContext}\`)`}, never from a literal or form value`,
            alternative,
          );
        } else {
          contextField(bound.path, `${vat}/anchor`);
        }
      }
    }

    if (view.kind === 'action') {
      checkActionView({
        view,
        pointer: vat,
        collection,
        access,
        surface: page.surface,
        catalog,
        report,
        need,
        contextField,
        contextSchema,
      });
      return;
    }

    // Fields: displayed values (list, detail) or form controls (edit, create).
    const editing = view.kind === 'edit' || view.kind === 'create';
    const edited = new Set<string>();
    const displayed = (binding: PlanBinding, at: string): ReadonlySet<JsonType> | undefined => {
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
        const field = contextField(bound.path, at);
        return field ? typesOf(field, contextSchema) : undefined;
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
    };
    for (const [index, field] of view.fields.entries()) {
      const at = `${vat}/fields/${index}`;
      const isEdit = Object.hasOwn(field, 'field');
      if ('input' in field || isEdit !== editing) {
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
        displayed(field.value, `${at}/value`);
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
      const control = controlFor(property);
      const editable = Object.keys(record.properties)
        .filter(
          (name) => name !== anchorField && !('problem' in controlFor(record.properties[name])),
        )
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
        const values = control.kind === 'select' ? control.values : [];
        const unknown = Object.keys(field.options).filter((value) => !values.includes(value));
        if (control.kind !== 'select' || unknown.length > 0) {
          report(
            'plan.field.options',
            `${at}/options`,
            control.kind === 'select'
              ? `options label values field \`${field.field}\` does not have: ${list(unknown)}`
              : `field \`${field.field}\` is not an enum, so it has no options to label`,
            control.kind === 'select'
              ? `Label only its enum values: ${list([...values])}.`
              : 'Remove options.',
          );
        }
      }
    }
    // A create's fixed values (`set`): record fields the form does not ask for, each a literal
    // the field's schema takes. They count toward the required fields.
    const fixed = new Set<string>();
    if (view.kind === 'create') {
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
    checkLinks(view.links, vat, (binding, at) => displayed(binding, at));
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

    const views = pageViews(page, at);
    // View ids: required in `views`, unique per page (they are data keys and form ids).
    const ids = new Set<string>();
    for (const { view, pointer, index } of views) {
      if (index === undefined) continue;
      if (view.id === undefined) {
        report(
          'plan.view.id',
          pointer,
          'a view in `views` needs an `id` (its data key and form id)',
          'Give every view in `views` a stable id, e.g. "items" or "add".',
        );
      } else if (ids.has(view.id)) {
        report(
          'plan.view.id',
          `${pointer}/id`,
          `view id \`${view.id}\` is used twice on this page`,
          'Give every view of a page its own id.',
        );
      } else {
        ids.add(view.id);
      }
    }
    const forms = views.filter(
      ({ view }) => isCollectionView(view) && ['edit', 'create', 'action'].includes(view.kind),
    ).length;
    const maxForms = storage?.limits['formsPerPage'] ?? 4;
    if (forms > maxForms) {
      report(
        'plan.view.forms',
        `${at}/views`,
        `the page has ${forms} edit, create or action views; a page holds at most ${maxForms} forms`,
        'Split the forms over several pages and link them.',
      );
    }

    const page$: PageScope = {
      pageId,
      pointer: at,
      surface: page.surface,
      surfaceAuthorable: surface?.authorable === true,
      contextSchema,
      contextFields,
      support: storage?.surfaces[page.surface],
      storage,
      usesContext: false,
    };
    for (const { view, pointer } of views) {
      if (isResourceView(view)) {
        checkResourceView(view, pointer, page$, surface);
      } else {
        checkCollectionView(view, pointer, page$);
      }
    }
    if (page.navigation && page$.usesContext) {
      report(
        'plan.navigation.requires_context',
        `${at}/navigation`,
        'a navigation entry opens the page without route context, but its source reads the context',
        'Remove navigation from this page, or bind its inputs to literals.',
      );
    }
  }

  for (const name of collectionNames) {
    if (!usedCollections.has(name)) {
      report(
        'plan.collection.unused',
        `/collections/${pointerSegment(name)}`,
        `collection \`${name}\` is declared but no view uses it`,
        'Remove it, or add a view over it (its records persist across feature versions).',
        'warning',
      );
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

/** The plan schema in one sentence: what a schema-valid plan is made of. */
const SCHEMA_HINT =
  'Follow protocol/schemas/feature-plan.schema.json: planVersion 1, feature, pins, permissions, optional collections (record schemas in the feature-storage subset; every field has a `type`) and pages, each with one `view` or up to four `views` with ids, over a host resource (`source`) or one of the plan’s collections (`collection`).';

/** What to write instead of a schema problem: specific where the problem says enough. */
function schemaAlternative(problem: SchemaProblem): string {
  const where = problem.schemaTitle ?? 'this object';
  const takes = problem.expected === undefined ? '' : `: ${where} takes ${list(problem.expected)}`;
  switch (problem.keyword) {
    case 'additionalProperties':
      return `Remove \`${problem.property ?? ''}\`${takes}.`;
    case 'required':
      return problem.property === undefined
        ? `Give it exactly one of ${list(problem.expected ?? [])}.`
        : `Add \`${problem.property}\`${takes}.`;
    case 'oneOf':
      return problem.expected === undefined
        ? SCHEMA_HINT
        : `Keep exactly one of ${list(problem.expected)}.`;
    case 'type': {
      const types = problem.expected ?? [];
      const words =
        types.length > 1
          ? `${types.slice(0, -1).join(', ')} or ${types.at(-1) ?? ''}`
          : types.join('');
      return `Write a ${words} value here.`;
    }
    case 'enum':
    case 'const':
      return `Use one of: ${(problem.expected ?? []).join(', ')}.`;
    default:
      return SCHEMA_HINT;
  }
}

/** What the checks of one page's views share. */
interface PageScope {
  readonly pageId: string;
  readonly pointer: string;
  readonly surface: string;
  readonly surfaceAuthorable: boolean;
  readonly contextSchema: unknown;
  readonly contextFields: readonly string[];
  /** The surface's storage support (catalog version 2), if any. */
  readonly support: SurfaceStorage | undefined;
  readonly storage: StorageSupport | undefined;
  /** Whether any view reads the route context (a navigation entry opens the page without it). */
  usesContext: boolean;
}

/** Every entity the catalog names: `names` relationships and access class anchors. */
function catalogEntities(catalog: CapabilityCatalog): Set<string> {
  const entities = new Set<string>();
  for (const capability of Object.values(catalog.capabilities)) {
    for (const relationship of capability?.relationships ?? []) {
      if (relationship.type === 'names' && relationship.entity !== undefined) {
        entities.add(relationship.entity);
      }
    }
  }
  if (catalog.catalogVersion === 2) {
    for (const support of Object.values(catalog.storage?.surfaces ?? {})) {
      for (const access of Object.values(support?.accessClasses ?? {})) {
        if (access) entities.add(access.anchor.entity);
      }
    }
  }
  return entities;
}

/** Why the lowered collection is not a valid `feature-storage` collection, if it is not. */
function storageProblem(name: string, collection: PlanCollection): string | undefined {
  try {
    validateValue('feature-storage', {
      protocol: 1,
      collections: { [name]: lowerCollection(collection) },
    });
    return undefined;
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error;
    return `${error.message} (${error.stage})`;
  }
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
function checkDisplayed(
  binding: PlanBinding,
  at: string,
  scope: DisplayScope,
): ReadonlySet<JsonType> | undefined {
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

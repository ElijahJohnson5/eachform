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
 * - Return after save (ADR-0039), `check-after-save.ts`: `plan.after_save.page`,
 *   `plan.after_save.no_parent`, `plan.after_save.message_field`
 * - Field kinds (ADR-0035), `check-kinds.ts`: `plan.field.kind_unsupported` (a kind outside the
 *   catalog's `storage.fieldTypes`), `plan.reference.unresolvable` (no resource lists the entity
 *   by name), `plan.reference.not_on_surface` (the page's surface reads none that does),
 *   `plan.sort.field` (a list sorted by a field that is not a top-level scalar)
 *
 * Page audiences (ADR-0023), `check-audience.ts`: `plan.audience.unknown_role` (not a role the
 * catalog declares), `plan.audience.excluded` (warning: the surface's declared roles leave it out).
 *
 * Regions (ADR-0031), `check-regions.ts`: `plan.region.unavailable`, `plan.region.mode`,
 * `plan.region.block_unknown`, `plan.region.block_twice`, `plan.region.view_unknown`,
 * `plan.region.view_twice`, `plan.region.view_unused` (warning), `plan.region.view_kind`,
 * `plan.region.empty`.
 *
 * Menus (ADR-0041), `check-navigation.ts`: `plan.navigation.unavailable`,
 * `plan.navigation.entry_unknown`, `plan.navigation.entry_reserved`, `plan.navigation.pages`,
 * `plan.navigation.twice`, `plan.navigation.group_twice`, `plan.navigation.label_taken`
 * (warning), `plan.navigation.limits`, `plan.navigation.empty`.
 *
 * Guards (ADR-0022, ADR-0026: with or without pages), `check-guards.ts`: `plan.empty`,
 * `plan.guard.unavailable`, `plan.guard.not_a_guard`, `plan.guard.rule_id`,
 * `plan.guard.field_unknown`, `plan.guard.condition_type`, `plan.guard.condition_value`,
 * `plan.guard.condition_depth`, `plan.guard.message_placeholder`.
 */

import { ProtocolError, digestJson, explainSchema, validateValue } from '@eachform/protocol';
import type { FeaturePlan, SchemaProblem } from '@eachform/protocol';

import { checkAudience } from './check-audience.ts';
import { checkCollections, checkUnusedCollections } from './check-collections.ts';
import { checkGuards } from './check-guards.ts';
import { checkNavigation } from './check-navigation.ts';
import { checkPages } from './check-pages.ts';
import { checkPermissions } from './check-permissions.ts';
import { checkCatalogContract, checkPins } from './check-pins.ts';
import { checkRegions } from './check-regions.ts';
import type { Report } from './check-support.ts';
import { checkContext, list } from './check-support.ts';

export { pointerSegment } from './check-support.ts';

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

/**
 * Checks `plan` against `catalog` and `contract`. Pure and deterministic: the same inputs give
 * the same diagnostics in the same order.
 *
 * The checks run in a fixed order, each appending to one list: the catalog's contract, the
 * plan's schema (stopping there when it is invalid), its pins, its collections, its pages and
 * their views, their audiences, unused collections, its guards, and last its permissions (against what the pages
 * need).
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
  const report: Report = (code, pointer, message, alternative, severity = 'error') => {
    diagnostics.push({ code, severity, pointer, message, alternative });
  };
  const done = (plan?: FeaturePlan): PlanCheck => ({
    ok: diagnostics.every((d) => d.severity !== 'error'),
    diagnostics,
    ...(plan ? { plan } : {}),
    catalogDigest,
    contractDigest,
  });

  checkCatalogContract(catalog, contractDigest, report);
  const plan = validPlan(inputs.plan);
  if (plan instanceof ProtocolError) {
    reportSchema(inputs.plan, plan, report);
    return done();
  }

  const ctx = checkContext(catalog, contract, plan, report);
  checkPins(ctx, catalogDigest, contractDigest);
  checkCollections(ctx);
  checkPages(ctx);
  checkRegions(ctx);
  checkNavigation(ctx);
  checkAudience(ctx);
  checkUnusedCollections(ctx);
  checkGuards(ctx);
  checkPermissions(ctx);
  return done(plan);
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

/** Why `value` is not a valid `feature-plan`: one diagnostic per distinct schema problem. */
function reportSchema(value: unknown, error: ProtocolError, report: Report): void {
  const problems = error.stage === 'schema' ? explainSchema('feature-plan', value) : [];
  for (const problem of problems) {
    report('plan.schema', problem.pointer, problem.message, schemaAlternative(problem));
  }
  if (problems.length === 0) {
    report(
      'plan.schema',
      '',
      `not a valid feature plan (${error.stage}): ${error.message}`,
      SCHEMA_HINT,
    );
  }
}

/** The plan schema in one sentence: what a schema-valid plan is made of. */
const SCHEMA_HINT =
  'Follow protocol/schemas/feature-plan.schema.json: planVersion 1, feature, pins, permissions, optional collections (record schemas in the feature-storage subset; every field has a `type`) and pages, each with one `view` or up to four `views` with ids, over a host resource (`source`) or one of the plan’s collections (`collection`), and optional guards: per hook up to eight rules of `id`, optional `when`, `require` and `deny` ({ reasonCode, message }).';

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
      if (problem.members !== undefined && problem.schemaTitle !== undefined) {
        return `Write a ${problem.schemaTitle} object here: it takes ${list(problem.members)}.`;
      }
      const words =
        types.length > 1
          ? `${types.slice(0, -1).join(', ')} or ${types.at(-1) ?? ''}`
          : types.join('');
      return `Write ${/^[aeiou]/.test(words) ? 'an' : 'a'} ${words} value here.`;
    }
    case 'enum':
    case 'const':
      return `Use one of: ${(problem.expected ?? []).join(', ')}.`;
    default:
      return SCHEMA_HINT;
  }
}

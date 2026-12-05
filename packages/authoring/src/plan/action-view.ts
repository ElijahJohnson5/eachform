/**
 * The plan checker's rules for `action` views (ADR-0018): a form over one record of the plan's
 * own collections that runs `steps` in order, at most one record transition and authorable host
 * actions. Generic: nothing here knows a feature, an action or a field by name.
 *
 * - A transition moves a string field with `enum` (never the anchor) from one of `from` to `to`
 *   (every value in the enum, `to` not among `from`), and the page's access class allows
 *   `transition`.
 * - An action step names an authorable action with an effect that the page surface offers
 *   (`triggers`); its permissions are needed; every input it binds exists in the action's input
 *   schema and has a fitting type, and every required input is bound. Bindings: literals, the
 *   route context, the view's record (`field`, `record`) or one of the view's form inputs.
 * - The view's fields are form inputs (`{ input, label }`), each fed into at least one action
 *   input, its control derived from that input's schema (as record fields are for edit views).
 */

import type {
  AccessClass,
  CapabilityCatalog,
  CollectionView,
  PlanCollection,
  PlanStep,
  PlanStepBinding,
} from '@eachform/protocol';

import { controlFor } from './controls.ts';
import type { JsonType } from './schema-types.ts';
import {
  fits,
  isRequired,
  literalProblem,
  propertyNames,
  requiredNames,
  schemaAt,
  typesOf,
} from './schema-types.ts';

type Report = (
  code: string,
  pointer: string,
  message: string,
  alternative: string,
  severity?: 'error' | 'warning',
) => void;

/** What the checker knows about the page and the view's collection when it checks the view. */
export interface ActionViewScope {
  readonly view: CollectionView;
  readonly pointer: string;
  readonly collection: PlanCollection;
  readonly access: AccessClass | undefined;
  readonly surface: string;
  readonly catalog: CapabilityCatalog;
  readonly report: Report;
  /** Records that the plan needs `permission`, first at `pointer`. */
  readonly need: (permission: string, pointer: string) => void;
  /** A route-context binding of the page: the field's schema, reported when it does not exist. */
  readonly contextField: (path: string, pointer: string) => unknown;
  readonly contextSchema: unknown;
}

const list = (names: readonly string[]): string =>
  names.length === 0 ? '(none)' : names.map((name) => `\`${name}\``).join(', ');

const segment = (value: string): string => value.replaceAll('~', '~0').replaceAll('/', '~1');

function isTransitionStep(step: PlanStep): step is Extract<PlanStep, { transition: unknown }> {
  return Object.hasOwn(step, 'transition');
}

/** The actions the surface offers to plans: authorable, with an effect, triggered there. */
function offeredActions(catalog: CapabilityCatalog, surface: string): string[] {
  const triggers = catalog.capabilities[`pageSurface:${surface}`]?.relationships ?? [];
  return triggers
    .filter((r) => r.type === 'triggers' && r.target?.startsWith('action:') === true)
    .map((r) => (r.target ?? '').slice('action:'.length))
    .filter((name) => catalog.capabilities[`action:${name}`]?.authorable === true)
    .toSorted();
}

/** The string `enum` of a property schema (empty for any other schema). */
function enumOf(schema: unknown): string[] {
  const values: unknown =
    typeof schema === 'object' && schema !== null ? Reflect.get(schema, 'enum') : undefined;
  const type: unknown =
    typeof schema === 'object' && schema !== null ? Reflect.get(schema, 'type') : undefined;
  return type === 'string' && Array.isArray(values)
    ? values.filter((v): v is string => typeof v === 'string')
    : [];
}

function checkTransition(
  scope: ActionViewScope,
  step: Extract<PlanStep, { transition: unknown }>,
  at: string,
): void {
  const { collection, report, access, view, surface } = scope;
  const { field, from, to } = step.transition;
  const property = collection.record.properties[field];
  const values = enumOf(property);
  const states = Object.entries(collection.record.properties)
    .filter(([name, schema]) => enumOf(schema).length > 0 && name !== collection.anchor.field)
    .map(([name]) => name)
    .toSorted();
  if (field === collection.anchor.field || values.length === 0) {
    report(
      'plan.transition.field',
      `${at}/transition/field`,
      field === collection.anchor.field
        ? `\`${field}\` is the collection's anchor; it never changes`
        : `\`${field}\` is not a string field with \`enum\` states of collection \`${view.collection}\``,
      `Move a state field: ${list(states)}.`,
    );
  } else {
    for (const [index, value] of [...from, to].entries()) {
      if (!values.includes(value)) {
        const pointer =
          index < from.length ? `${at}/transition/from/${index}` : `${at}/transition/to`;
        report(
          'plan.transition.value',
          pointer,
          `\`${value}\` is not a state of \`${field}\``,
          `Use its states: ${list(values)}.`,
        );
      }
    }
    if (from.includes(to)) {
      report(
        'plan.transition.value',
        `${at}/transition/to`,
        `the transition moves to \`${to}\`, which is one of its own from states`,
        'Move from the states the record may be in to a different one.',
      );
    }
  }
  if (access && !access.operations.includes('transition')) {
    report(
      'plan.access.operation',
      `${at}/transition`,
      `a transition needs \`transition\`, which access class \`${collection.access}\` does not allow on \`${surface}\``,
      `Leave the record as it is, or use a class that allows transitions; it allows ${list([...access.operations])}.`,
    );
  }
}

/** One step input: the schema of the action input it feeds (`target`) and its binding. */
function checkInput(
  scope: ActionViewScope,
  binding: PlanStepBinding,
  target: unknown,
  inputSchema: unknown,
  at: string,
  inputs: Map<string, unknown>,
): void {
  const { report, collection, view } = scope;
  const wanted = typesOf(target, inputSchema);
  let types: ReadonlySet<JsonType> | undefined;
  if (Object.hasOwn(binding, 'const')) {
    const problem = literalProblem(binding.const, target);
    if (problem !== undefined) {
      report(
        'plan.binding.type_mismatch',
        `${at}/const`,
        `the literal does not fit the action input: ${problem}`,
        'Bind a literal the input accepts.',
      );
    }
    return;
  }
  if (binding.context !== undefined) {
    const field = scope.contextField(binding.context, at);
    if (field === undefined) return;
    types = typesOf(field, scope.contextSchema);
  } else if (binding.record !== undefined) {
    types = new Set<JsonType>(['string']);
  } else if (binding.field !== undefined) {
    const field = schemaAt(collection.record, binding.field, collection.record);
    if (!field) {
      report(
        'plan.field.unknown',
        `${at}/field`,
        `collection \`${view.collection}\` has no field \`${binding.field}\``,
        `Bind one of its fields: ${list(propertyNames(collection.record))}.`,
      );
      return;
    }
    types = typesOf(field, collection.record);
  } else if (binding.input !== undefined) {
    if (!inputs.has(binding.input)) inputs.set(binding.input, target);
    return;
  }
  if (!fits(types, wanted)) {
    report(
      'plan.binding.type_mismatch',
      at,
      'the bound value does not have the type the action input needs',
      'Bind a value of the input’s type, a form input or a literal.',
    );
  }
}

function checkAction(
  scope: ActionViewScope,
  step: Extract<PlanStep, { action: string }>,
  at: string,
  inputs: Map<string, unknown>,
): void {
  const { catalog, report, surface } = scope;
  const id = `action:${step.action}`;
  const action = catalog.capabilities[id];
  const offered = offeredActions(catalog, surface);
  if (!action?.authorable) {
    const why = catalog.diagnostics.find((d) => d.capability === id && d.severity === 'warning');
    report(
      'plan.capability.unavailable',
      `${at}/action`,
      action
        ? `action \`${step.action}\` is not authorable${why ? `: ${why.message}` : ''}`
        : `action \`${step.action}\` is not in the catalog`,
      `Run one of the actions this surface offers: ${list(offered)}.`,
    );
    return;
  }
  if (!offered.includes(step.action)) {
    report(
      'plan.capability.not_on_surface',
      `${at}/action`,
      `page surface \`${surface}\` does not offer action \`${step.action}\``,
      `Run one of the actions this surface offers: ${list(offered)}.`,
    );
  }
  for (const permission of action.permissions) scope.need(permission, `${at}/action`);
  const key = action.schemas['input'];
  const inputSchema = key === undefined ? undefined : catalog.schemas[key];
  for (const [name, binding] of Object.entries(step.input)) {
    if (binding === undefined) continue;
    const bindingAt = `${at}/input/${segment(name)}`;
    const target = schemaAt(inputSchema, name);
    if (!target) {
      report(
        'plan.binding.unknown_field',
        bindingAt,
        `action \`${step.action}\` has no input \`${name}\``,
        `Bind one of its inputs: ${list(propertyNames(inputSchema))}.`,
      );
      continue;
    }
    checkInput(scope, binding, target, inputSchema, bindingAt, inputs);
  }
  for (const name of requiredNames(inputSchema)) {
    if (!Object.hasOwn(step.input, name) && isRequired(inputSchema, name)) {
      report(
        'plan.binding.missing_required',
        `${at}/input`,
        `action \`${step.action}\` needs input \`${name}\``,
        `Bind \`${name}\` to the record, the route context, a form input or a literal.`,
      );
    }
  }
}

/** The view's fields: form inputs, each fed into an action input and controllable. */
function checkFields(scope: ActionViewScope, inputs: ReadonlyMap<string, unknown>): void {
  const { view, pointer, report } = scope;
  const seen = new Set<string>();
  for (const [index, field] of view.fields.entries()) {
    const at = `${pointer}/fields/${index}`;
    if (!('input' in field)) {
      report(
        'plan.field.kind',
        at,
        'an action view takes form inputs ({ "input", "label" }), not record fields or values',
        'Write { "input": "<name>", "label": "…" } and bind it in a step ({ "input": "<name>" }).',
      );
      continue;
    }
    if (seen.has(field.input)) {
      report(
        'plan.field.duplicate',
        `${at}/input`,
        `input \`${field.input}\` already has a control in this form`,
        'Give each input one control.',
      );
      continue;
    }
    seen.add(field.input);
    const target = inputs.get(field.input);
    if (target === undefined) {
      report(
        'plan.field.unused',
        `${at}/input`,
        `no step uses input \`${field.input}\``,
        `Bind it in an action step ({ "input": "${field.input}" }), or remove it.`,
      );
      continue;
    }
    const control = controlFor(target, false);
    if ('problem' in control) {
      report(
        'plan.field.not_editable',
        `${at}/input`,
        `input \`${field.input}\` cannot be a form control: ${control.problem}`,
        'Bind that action input to the record, the route context or a literal instead.',
      );
    } else if (field.options !== undefined) {
      const values = control.kind === 'select' ? control.values : [];
      const unknown = Object.keys(field.options).filter((value) => !values.includes(value));
      if (control.kind !== 'select' || unknown.length > 0) {
        report(
          'plan.field.options',
          `${at}/options`,
          `options label values input \`${field.input}\` does not take: ${list(unknown)}`,
          control.kind === 'select' ? `Label only: ${list([...values])}.` : 'Remove options.',
        );
      }
    }
  }
  for (const name of inputs.keys()) {
    if (!seen.has(name)) {
      report(
        'plan.step.input_unknown',
        `${pointer}/steps`,
        `a step binds form input \`${name}\`, which the view does not ask for`,
        `Add { "input": "${name}", "label": "…" } to the view's fields.`,
      );
    }
  }
}

/** Every rule of an `action` view (its record binding is checked like a detail view's). */
export function checkActionView(scope: ActionViewScope): void {
  const { view, pointer, report } = scope;
  const steps = view.steps ?? [];
  if (steps.length === 0) {
    report(
      'plan.view.steps',
      pointer,
      'an action view needs `steps`: a transition and/or host actions, in order',
      'Add steps, or use an edit view to change record fields.',
    );
  }
  const ids = new Set<string>();
  let transitions = 0;
  const inputs = new Map<string, unknown>();
  for (const [index, step] of steps.entries()) {
    const at = `${pointer}/steps/${index}`;
    if (ids.has(step.id)) {
      report(
        'plan.step.id',
        `${at}/id`,
        `step id \`${step.id}\` is used twice`,
        'Give every step its own id.',
      );
    }
    ids.add(step.id);
    if (isTransitionStep(step)) {
      transitions += 1;
      if (transitions > 1) {
        report(
          'plan.step.transition',
          at,
          'an action view moves its record at most once',
          'Keep one transition step; split other changes into another view.',
        );
      }
      checkTransition(scope, step, at);
    } else {
      checkAction(scope, step, at, inputs);
    }
  }
  checkFields(scope, inputs);
}

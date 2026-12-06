/**
 * Lowering of an `action` view (ADR-0018): the view's record is a record source (data key = the
 * view id, its id from the route context like a detail view's), and the view is a form (form id =
 * the view id) whose `submit.steps` are the plan's steps:
 *
 * - `transition` → `{ id, transition: { record: <view id>, field, from, to } }`
 * - `action` → `{ id, action: { name, input } }`, each input a literal, `slot.<path>` (route
 *   context), `data.<view id>.body.<path>` (`field`), `data.<view id>.<name>` (`record`) or
 *   `form.<input>` (a form input).
 *
 * The form's controls are the view's inputs, each typed like the action input it feeds
 * (`controls.ts`), with no initial value; a choice's options read by the plan's labels, else the
 * provider's titles, else in words (`host-choices.ts`). Generic: nothing here knows a feature or
 * an action.
 */

import type {
  CapabilityCatalog,
  CollectionView,
  InputField,
  PlanStepBinding,
} from '@eachform/protocol';

import { controlFor } from './controls.ts';
import type { Control } from './controls.ts';
import { hostChoiceLabel, hostChoices } from './host-choices.ts';
import { schemaAt } from './schema-types.ts';

/** A step input as a `ui-tree` step value. */
function stepValue(binding: PlanStepBinding, key: string): unknown {
  if (Object.hasOwn(binding, 'const')) return binding.const;
  if (binding.context !== undefined) return { bind: `slot.${binding.context}` };
  if (binding.record !== undefined) return { bind: `data.${key}.${binding.record}` };
  if (binding.field !== undefined) return { bind: `data.${key}.body.${binding.field}` };
  return { bind: `form.${binding.input ?? ''}` };
}

/** The action input schema each form input feeds (the first step that binds it). */
function inputTargets(view: CollectionView, catalog: CapabilityCatalog): Map<string, unknown> {
  const targets = new Map<string, unknown>();
  for (const step of view.steps ?? []) {
    if (!('action' in step)) continue;
    const capability = catalog.capabilities[`action:${step.action}`];
    const key = capability?.schemas['input'];
    const schema = key === undefined ? undefined : catalog.schemas[key];
    for (const [name, binding] of Object.entries(step.input)) {
      const input = binding?.input;
      if (input !== undefined && !targets.has(input)) targets.set(input, schemaAt(schema, name));
    }
  }
  return targets;
}

function controlNode(field: InputField, control: Control, target: unknown): unknown {
  const base = { name: field.input, label: field.label };
  switch (control.kind) {
    case 'select': {
      // The plan's label, else the provider's title, else in words (ADR-0035, "Host choices").
      const choices = hostChoices(target) ?? [];
      const hostLabel = (value: string): string => {
        const choice = choices.find((candidate) => candidate.value === value);
        return choice === undefined ? value : hostChoiceLabel(choice);
      };
      return {
        type: 'select',
        ...base,
        options: control.values.map((value) => ({
          value,
          label: field.options?.[value] ?? hostLabel(value),
        })),
      };
    }
    case 'text':
      return { type: 'input', inputType: 'text', ...base, maxLength: control.maxLength };
    case 'number':
      return {
        type: 'input',
        inputType: 'number',
        ...base,
        ...(control.min === undefined ? {} : { min: control.min }),
        ...(control.max === undefined ? {} : { max: control.max }),
      };
    default:
      return { type: 'checkbox', ...base };
  }
}

/** The form node of an `action` view whose data key and form id is `key`. */
export function actionForm(view: CollectionView, key: string, catalog: CapabilityCatalog): unknown {
  const targets = inputTargets(view, catalog);
  const children = view.fields.flatMap((field) => {
    if (!('input' in field)) return [];
    const target = targets.get(field.input);
    const control = controlFor(target, false);
    if ('problem' in control) {
      throw new Error(`input ${field.input} cannot be a control (check the plan first)`);
    }
    return [controlNode(field, control, target)];
  });
  const steps = (view.steps ?? []).map((step) =>
    'transition' in step
      ? { id: step.id, transition: { record: key, ...step.transition } }
      : {
          id: step.id,
          action: {
            name: step.action,
            input: Object.fromEntries(
              Object.entries(step.input).flatMap(([name, binding]) =>
                binding === undefined ? [] : [[name, stepValue(binding, key)]],
              ),
            ),
          },
        },
  );
  return {
    type: 'form',
    id: key,
    submit: { steps },
    children,
    ...(view.submitLabel === undefined ? {} : { submitLabel: view.submitLabel }),
  };
}

/** The actions an `action` view's steps run. */
export function stepActions(view: CollectionView): string[] {
  return (view.steps ?? []).flatMap((step) => ('action' in step ? [step.action] : []));
}
